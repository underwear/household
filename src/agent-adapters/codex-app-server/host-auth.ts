import { spawn } from "node:child_process";
import { chmod, lstat, mkdtemp, mkdir, readFile, realpath, rename, rm, stat, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { parseSubscriptionMarker } from "./auth";
import { hostCodex } from "./host-codex";

export interface LocalCodexAuth {
  accountId: string;
  accessToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** When the access token was issued (its `iat`), epoch milliseconds; absent when it doesn't say. */
  issuedAt?: number;
  /** When Codex last renewed the store (auth.json's `last_refresh`), epoch milliseconds; absent when unknown. */
  lastRefreshAt?: number;
}

const invalid = () => new Error("Codex ChatGPT authentication is unavailable or invalid; sign in to Codex again");

/** Host-only: never send this result to a pet, config response, or log. No API-key fallback. */
export async function readLocalCodexAuth(accountId?: string, options: { home?: string; now?: number } = {}): Promise<LocalCodexAuth> {
  try {
    if (!options.home) throw invalid();
    const auth = JSON.parse(await readFile(join(options.home, "auth.json"), "utf8"));
    if (auth.auth_mode !== "chatgpt" || !auth.tokens || typeof auth.tokens.account_id !== "string" || !auth.tokens.account_id) throw invalid();
    if (accountId !== undefined && auth.tokens.account_id !== accountId) throw invalid();
    const accessToken = auth.tokens.access_token;
    if (typeof accessToken !== "string") throw invalid();
    const pieces = accessToken.split(".");
    if (pieces.length !== 3 || pieces.some((piece) => !/^[A-Za-z0-9_-]+$/.test(piece))) throw invalid();
    const claims = JSON.parse(Buffer.from(pieces[1]!, "base64url").toString("utf8"));
    const expiresAt = claims.exp * 1000;
    if (typeof claims.exp !== "number" || !Number.isFinite(expiresAt) || expiresAt <= (options.now ?? Date.now())) throw invalid();
    const claimedAccount = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
    if (claimedAccount !== undefined && claimedAccount !== auth.tokens.account_id) throw invalid();
    const issuedAt = typeof claims.iat === "number" && Number.isFinite(claims.iat) ? claims.iat * 1000 : undefined;
    const lastRefreshAt = typeof auth.last_refresh === "string" ? Date.parse(auth.last_refresh) : Number.NaN;
    return {
      accountId: auth.tokens.account_id, accessToken, expiresAt,
      ...(issuedAt !== undefined ? { issuedAt } : {}),
      ...(Number.isFinite(lastRefreshAt) ? { lastRefreshAt } : {}),
    };
  } catch {
    // JSON parse errors can quote token contents; filesystem and protocol errors can expose host paths.
    throw invalid();
  }
}

/** No inherited API keys, provider/base-URL overrides, proxy, config, or workspace. */
export function codexAuthEnvironment(home: string, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = { CODEX_HOME: home };
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (source[key]) env[key] = source[key]!;
  }
  return env;
}

/**
 * Refreshes managed auth stores, one refresh of a store at a time: asked again while one runs (by the same path or
 * another link to the same auth.json), it joins that one. Everything in a process that refreshes the same stores
 * shares one, so two refreshes of a store never overlap (each rotates its refresh token). Another process's
 * refresher is not seen: refreshes from two processes can still overlap.
 */
export class CodexRefresher {
  private readonly running = new Map<string, Promise<void>>();
  /** The refreshes of each store that failed in a row: kept here, so a keeper started again (a reload) waits on as well. */
  readonly failures: RefreshFailures = new Map();
  /** Each store a keeper is renewing (`RefreshReservations`): shared, so a keeper started meanwhile waits for its outcome. */
  readonly reservations: RefreshReservations = new Map();

  constructor(private readonly run: (home: string, cwd: string) => Promise<void> = runCodexAuthServer) {}

  /** Refresh only the managed auth store. Never creates a thread, starts a turn, or authorizes a server request. */
  async refresh(home: string): Promise<void> {
    let source: string;
    try { source = await realpath(join(home, "auth.json")); } catch { throw invalid(); }
    const existing = this.running.get(source);
    if (existing) return existing;
    const work = refreshFile(source, this.run);
    this.running.set(source, work);
    try { await work; } finally { if (this.running.get(source) === work) this.running.delete(source); }
  }
}

async function refreshFile(source: string, run: (home: string, cwd: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(dirname(source), ".household-auth-refresh-"));
  const home = join(root, "home");
  const linked = join(home, "auth.json");
  try {
    await mkdir(home, { mode: 0o700 });
    const before = await stat(source);
    await symlink(source, linked);
    await run(home, root);
    // Some CLI versions atomically replace auth.json rather than writing through its symlink. Move the
    // newly refreshed store back, without reading/copying refresh tokens or leaving a second credential file.
    const updated = await lstat(linked);
    if (!updated.isSymbolicLink()) {
      const after = await stat(source);
      if (!updated.isFile() || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.size !== after.size) throw invalid();
      await chmod(linked, 0o600);
      await rename(linked, source);
    }
  } catch {
    throw invalid();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function runCodexAuthServer(home: string, cwd: string, command = hostCodex(), timeoutMs = 30_000): Promise<void> {
  const child = spawn(command, ["app-server", "--stdio", "-c", 'forced_login_method="chatgpt"', "-c", 'model_provider="openai"', "-c", 'cli_auth_credentials_store="file"'], {
    cwd, env: codexAuthEnvironment(home), stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.resume();
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout });
  let closed = false;
  const ended = new Promise<void>((done) => child.once("close", () => { closed = true; done(); }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((done, reject) => {
      const fail = () => reject(invalid());
      const send = (packet: object) => child.stdin.write(`${JSON.stringify(packet)}\n`);
      timer = setTimeout(fail, timeoutMs);
      child.once("error", fail);
      child.once("exit", fail);
      let initialized = false;
      lines.on("line", (line) => {
        if (line.length > 1024 * 1024) return fail();
        let packet;
        try { packet = JSON.parse(line); } catch { return fail(); }
        if (packet.method && packet.id !== undefined) {
          send({ id: packet.id, error: { code: -32601, message: "Auth-only client" } });
          return fail();
        }
        if (packet.id === 1 && !initialized) {
          if (packet.error) return fail();
          initialized = true;
          send({ method: "initialized", params: {} });
          send({ id: 2, method: "account/read", params: { refreshToken: true } });
        } else if (packet.id === 2 && initialized) {
          if (packet.error || packet.result?.account?.type !== "chatgpt") return fail();
          done();
        }
      });
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "household_auth", title: "Household auth", version: "0.1.0" } } });
    });
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill("SIGTERM");
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([ended, new Promise<void>((done) => { killTimer = setTimeout(done, 500); })]);
    clearTimeout(killTimer);
    if (!closed) {
      child.kill("SIGKILL");
      await ended;
    }
    lines.close();
  }
}

export interface CodexRefreshOptions {
  keys: { name: string; value: string; home: string }[];
  /** undefined revokes a previously published credential. */
  onToken: (name: string, token: string | undefined) => void | Promise<void>;
  /** Fixed diagnostic text only, never exceptions from auth or the child. */
  log?: (text: string) => void;
  /** A refresh of the key's store started (`true`) or has its outcome (`false`): `KeeperOptions.renewing`. */
  renewing?: (name: string, underway: boolean) => void;
  /** Whether a refresh may start now (false once Household is stopping): `KeeperOptions.mayRenew`. */
  mayRenew?: () => boolean;
}

/** By store (its home): refreshes that failed in a row, and when the next may run. */
export type RefreshFailures = Map<string, { count: number; retryAt: number }>;
/**
 * By store (its home): a keeper's renewal under way, from its refresh to the outcome recorded (the store read again,
 * success or the next backoff). Settles once that outcome is there to read.
 */
export type RefreshReservations = Map<string, Promise<void>>;

export interface CodexRefreshDependencies {
  read?: (accountId: string, home: string) => Promise<LocalCodexAuth>;
  /** Refreshes a store: a `CodexRefresher` shared with every other refresh of the same stores. */
  refresh: (home: string) => Promise<void>;
  now?: () => number;
  /** Maximum time between reads of the stores (a read is a file read: it starts no process and exchanges nothing). */
  intervalMs?: number;
  /** The first wait after a failed refresh; it doubles with each failure in a row, up to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
  /** Runs `run` after `ms` (tests drive a clock of their own); returns its cancel. */
  after?: (ms: number, run: () => Promise<void>) => () => void;
  /** Shared by every keeper of the same stores (`CodexRefresher.failures`), so a reload does not retry at once. */
  failures?: RefreshFailures;
  /** Shared too (`CodexRefresher.reservations`): one renewal of a store at a time, its outcome recorded before another. */
  reservations?: RefreshReservations;
  /** Whether store `home` is held by a removal's deletion: not looked at (no refresh, no failure, nothing published). */
  held?: (home: string) => boolean;
}

const DAY_MS = 24 * 60 * 60_000;
/**
 * Codex's own age of a store that gets a scheduled refresh (`TOKEN_REFRESH_INTERVAL`, 8 days, in
 * codex-rs/login/src/auth/manager.rs). Codex itself refreshes a managed store only when its access token is within
 * 5 minutes of expiry or, for a token without an expiry, when `last_refresh` is older than that.
 */
const CODEX_REFRESH_AGE_MS = 8 * DAY_MS;
/** A token this close to its expiry is not handed out any more. */
const USABLE_MARGIN_MS = 30_000;

/**
 * When a store is due for a refresh: a day before its access token expires (half its lifetime for a token that
 * lives less than two days), or once Codex's own refresh age has passed since its last refresh, whichever is first.
 * `account/read {refreshToken: true}` exchanges the refresh token unconditionally (a forced refresh, which rotates
 * it), so the keeper asks for one only when this has come.
 */
export function refreshDueAt(auth: LocalCodexAuth): number {
  const since = auth.issuedAt ?? auth.lastRefreshAt;
  const lifetime = since !== undefined && since < auth.expiresAt ? auth.expiresAt - since : undefined;
  const due = auth.expiresAt - Math.min(DAY_MS, lifetime === undefined ? DAY_MS : lifetime / 2);
  return auth.lastRefreshAt === undefined ? due : Math.min(due, auth.lastRefreshAt + CODEX_REFRESH_AGE_MS);
}

/**
 * Initial credentials are ready before resolving: each key's token, or none for a key without a usable one (never a
 * failure of the whole keeper, so the other keys' bots go on); stop prevents any subsequent publication. A store is refreshed only
 * when it is due (`refreshDueAt`) or unusable; a refresh that fails, or leaves the store still due, waits longer each
 * time before the next. A token that is still valid stays published meanwhile; one that is not is revoked.
 */
export async function startCodexRefresh(options: CodexRefreshOptions, deps: CodexRefreshDependencies): Promise<{ stop(): void }> {
  if (options.keys.length === 0) return { stop() {} };
  // A key whose marker or dedicated store is not one has no token, ever: said once, as for a store without one; the
  // others are kept as ever. Missing authentication is each key's own outcome, never the keeper's failure.
  const unusable = options.keys.filter(({ value, home }) => !parseSubscriptionMarker(value) || !home);
  const keys = options.keys.flatMap(({ name, value, home }) => {
    const accountId = parseSubscriptionMarker(value);
    return accountId && home ? [{ name, accountId, home }] : [];
  });
  const now = deps.now ?? Date.now;
  const read = deps.read ?? ((accountId, home) => readLocalCodexAuth(accountId, { home, now: now() }));
  const refresh = deps.refresh;
  const intervalMs = deps.intervalMs ?? 60_000;
  const retryMs = deps.retryMs ?? 30_000;
  const maxRetryMs = deps.maxRetryMs ?? 30 * 60_000;
  const after = deps.after ?? ((ms, run) => {
    const timer = setTimeout(() => { void run(); }, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  });
  let stopped = false;
  let cancel: (() => void) | undefined;
  const failures: RefreshFailures = deps.failures ?? new Map();
  const reservations: RefreshReservations = deps.reservations ?? new Map();
  const published = new Map<string, string | undefined>();
  const publish = async (name: string, token: string | undefined) => {
    if (stopped || (published.has(name) && published.get(name) === token)) return;
    await options.onToken(name, token);
    published.set(name, token);
  };
  /** The key's usable token, or undefined: never an error, which could quote the store. */
  const current = async (accountId: string, home: string): Promise<LocalCodexAuth | undefined> => {
    try {
      const auth = await read(accountId, home);
      return auth.accountId === accountId && auth.expiresAt > now() + USABLE_MARGIN_MS ? auth : undefined;
    } catch {
      return undefined;
    }
  };
  const schedule = (ms: number) => {
    if (stopped) return;
    cancel = after(Math.max(1000, ms), () => update().catch(() => {
      options.log?.("Codex credential publication failed");
      schedule(retryMs);
    }));
  };
  const update = async (): Promise<void> => {
    // The keys whose renewal this check started: their outcome is published (or not, if stopped) before it ends.
    const renewing: string[] = [];
    try { await check(renewing); }
    finally { for (const name of renewing) options.renewing?.(name, false); }
  };
  const check = async (renewing: string[]): Promise<void> => {
    const tokens = new Map<string, LocalCodexAuth | undefined>();
    let wake = now() + intervalMs;
    for (const home of new Set(keys.map((key) => key.home))) {
      if (deps.held?.(home)) continue;
      const own = keys.filter((key) => key.home === home);
      const readAll = async () => { for (const { name, accountId } of own) tokens.set(name, await current(accountId, home)); };
      const due = () => own.some(({ name }) => { const auth = tokens.get(name); return !auth || now() >= refreshDueAt(auth); });
      // One check of a store at a time, from its first read to its outcome recorded: a keeper that finds another's
      // (a reload landed meanwhile) waits for it and starts its own from the beginning, so it never reads a token the
      // other is exchanging and never starts a second exchange of the same refresh token.
      for (let held = reservations.get(home); held; held = reservations.get(home)) {
        await held;
        if (stopped) return;
      }
      let release!: () => void;
      reservations.set(home, new Promise<void>((done) => { release = done; }));
      try {
        await readAll();
        if (stopped) return;
        // Not due (renewed by another process, signed in anew): nothing failing to wait on any more.
        if (!due()) failures.delete(home);
        const failed = failures.get(home);
        // A token this keeper handed out that is unusable now (it ran out, its store went bad): renewed at once, even
        // during a backoff, before it is withdrawn. A keeper started during a backoff (a reload) has handed out nothing:
        // it waits for it, whatever its store holds.
        const lapsed = own.some(({ name }) => published.get(name) !== undefined && !tokens.get(name));
        if (due() && (!failed || now() >= failed.retryAt || lapsed)) {
          // Household is stopping: no refresh starts (the stop waits only for those under way), nothing is scheduled.
          if (options.mayRenew?.() === false) return;
          for (const { name } of own) { renewing.push(name); options.renewing?.(name, true); }
          // Codex's account/read can answer even when its refresh failed: whether the store is still due tells.
          try { await refresh(home); } catch { /* judged by the store below */ }
          if (stopped) return;
          await readAll();
          if (stopped) return;
          if (due()) {
            const count = (failed?.count ?? 0) + 1;
            const wait = Math.min(maxRetryMs, retryMs * 2 ** (count - 1));
            failures.set(home, { count, retryAt: now() + wait });
            const kept = own.every(({ name }) => tokens.get(name));
            options.log?.(kept
              ? `Codex subscription refresh failed; its current token stays in use, next try in ${wait < 60_000 ? `${Math.ceil(wait / 1000)} s` : `${Math.ceil(wait / 60_000)} min`}`
              : "Codex subscription refresh failed; its gateway credential was revoked");
          } else {
            failures.delete(home);
          }
        }
      } finally {
        reservations.delete(home);
        release();
      }
      const failing = failures.get(home);
      if (failing) wake = Math.min(wake, failing.retryAt);
      for (const { name } of own) {
        const auth = tokens.get(name);
        if (!auth) continue;
        // A failing store is retried on its own clock; any token is let go before it expires.
        if (!failing) wake = Math.min(wake, refreshDueAt(auth));
        wake = Math.min(wake, auth.expiresAt - USABLE_MARGIN_MS);
      }
    }
    // A key with no usable token at the start is published as having none (its bots wait for a sign-in: the next reload
    // that finds one places them); the keeper goes on watching each store, as for one revoked later.
    for (const { name } of keys) await publish(name, tokens.get(name)?.accessToken);
    schedule(wake - now());
  };
  for (const { name } of unusable) await publish(name, undefined);
  if (keys.length === 0) return { stop() { stopped = true; } };
  await update();
  return { stop() { stopped = true; cancel?.(); } };
}
