import type { RenewalHold, SigninVm } from "../../core/credential-source";
import { parseChatgptStore, parseSubscriptionMarker, publishable, type ChatgptStore, USABLE_MARGIN_MS } from "./auth";

/*
 * ChatGPT sign-ins renewed in throwaway VMs of the Codex image (p6-design.md §4.6, P6.4a), split as Claude's are:
 *
 * - A keeper per reload generation (`startCodexRefresh`) only reads each key's store (bounded, by core's checked rules),
 *   publishes its usable token with its usable cutoff, and asks for a renewal when one is due, never before the reload
 *   that started it has finished (the first-look rule). It never takes a store's lock and never waits for a renewal.
 * - One renewal worker per live source (`CodexRenewals`) renews one key at a time, first come first served. Its VM is
 *   booted with no lock held (its network needs a reload, whose first looks must never wait on a lock this holds); the
 *   store's lock covers only the final reread and checks, the exchange, its recovery, the durable write and the outcome.
 *   The VM is closed outside it. Failures and retry times are the worker's, so they outlive any keeper.
 */

/** What a renewal's exchange came to: nothing sent (`dispatched: false`), or possibly sent, with what was read back. */
export type ExchangeOutcome =
  | { dispatched: false; refused: boolean }
  | { dispatched: true; readBack?: string };

export interface CodexRenewalDeps {
  /** Key `name`'s store, read by core's checked rules (bounded); undefined when there is none. Throws on a refusal. */
  readStore(name: string): Promise<string | undefined>;
  /** Key `name`'s store written whole and synced. */
  writeStore(name: string, text: string): Promise<void>;
  /** Boots a renewal VM; `signal` gives up one still waiting for a place or booting. */
  launch(signal: AbortSignal): Promise<SigninVm>;
  /** The exchange in `vm` with `input` (the store's bytes), and the recovery of what it wrote (`vmExchange`). */
  exchange(vm: SigninVm, input: string, guard: { still(): boolean; signal: AbortSignal }): Promise<ExchangeOutcome>;
  /** Best effort, after the outcome: what of the store the VM still holds goes. False: it could not be cleaned up. */
  cleanup?(vm: SigninVm): Promise<boolean>;
  now?(): number;
  /** The first wait after a failed renewal; doubling with each in a row, up to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
  /** Fixed words only (never what Codex or the VM said). */
  log?(text: string): void;
  /** Writes tried again within one renewal before its outcome is said to be lost (H9). */
  writeTries?: number;
}

/** How a renewal is asked for: a token a keeper had published now unusable (`force`: even during a backoff). */
export interface RenewalAsk { force?: boolean; mayRenew?(): boolean; log?(text: string): void }

/** What a keeper is told of a key's renewals. */
export interface RenewalWatcher {
  /** A renewal of the key started (`true`) or has its outcome (`false`). */
  renewing(underway: boolean): void;
  /** Its outcome is on disk: read the store again. */
  landed(): void;
}

const DAY_MS = 24 * 60 * 60_000;
/**
 * Codex's own age of a store that gets a scheduled refresh (`TOKEN_REFRESH_INTERVAL`, 8 days, in
 * codex-rs/login/src/auth/manager.rs). Codex itself refreshes a managed store only when its access token is within
 * 5 minutes of expiry or, for a token without an expiry, when `last_refresh` is older than that.
 */
const CODEX_REFRESH_AGE_MS = 8 * DAY_MS;

/**
 * When a store is due for a refresh: a day before its access token expires (half its lifetime for a token that
 * lives less than two days), or once Codex's own refresh age has passed since its last refresh, whichever is first.
 * `account/read {refreshToken: true}` exchanges the refresh token unconditionally (a forced refresh, which rotates
 * it), so a renewal is asked for only when this has come.
 */
export function refreshDueAt(auth: Pick<ChatgptStore, "expiresAt" | "issuedAt" | "lastRefreshAt">): number {
  const since = auth.issuedAt ?? auth.lastRefreshAt;
  const lifetime = since !== undefined && since < auth.expiresAt ? auth.expiresAt - since : undefined;
  const due = auth.expiresAt - Math.min(DAY_MS, lifetime === undefined ? DAY_MS : lifetime / 2);
  return auth.lastRefreshAt === undefined ? due : Math.min(due, auth.lastRefreshAt + CODEX_REFRESH_AGE_MS);
}

/** Store `text` of account `accountId`, parsed; undefined when it is none (malformed, another account's, absent). */
function storeOf(text: string | undefined, accountId: string): ChatgptStore | undefined {
  if (text === undefined) return undefined;
  try {
    const store = parseChatgptStore(text);
    return store.accountId === accountId ? store : undefined;
  } catch { return undefined; }
}

const waitWords = (ms: number) => (ms < 60_000 ? `${Math.ceil(ms / 1000)} s` : `${Math.ceil(ms / 60_000)} min`);

interface InFlight { accountId: string; controller: AbortController; aborted: boolean; over: Promise<void> }

/** The renewals of one live source's ChatGPT sign-ins: one at a time, their outcomes and backoffs kept here. */
export class CodexRenewals {
  private readonly queue: string[] = [];
  private readonly asks = new Map<string, { accountId: string } & RenewalAsk>();
  private readonly inFlight = new Map<string, InFlight>();
  /** By key: failed renewals in a row and when the next may run (outlives every keeper). */
  readonly failures = new Map<string, { count: number; retryAt: number }>();
  private readonly watchers = new Map<string, Set<RenewalWatcher>>();
  private readonly holds = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private running: Promise<void> | undefined;

  constructor(private readonly deps: CodexRenewalDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** Whether key `name`'s renewals are held (a removal is deleting its sign-in, or a failed edit's provisional hold). */
  held(name: string): boolean { return (this.holds.get(name) ?? 0) > 0; }

  /** Key `name`'s failure record, if its last renewals failed. */
  failure(name: string): { count: number; retryAt: number } | undefined { return this.failures.get(name); }

  /** Key `name` is renewed or signed in anew (seen not due): nothing failing to wait on any more. */
  clearFailure(name: string): void { this.failures.delete(name); }

  /** Whether a renewal of key `name` is under way (booting, exchanging or recovering). */
  underway(name: string): boolean { return this.inFlight.has(name); }

  /** Runs `job` holding key `name`'s store, once every job before it has ended. */
  lock<T>(name: string, job: () => Promise<T>): Promise<T> {
    const before = this.locks.get(name) ?? Promise.resolve();
    const run = before.then(job, job);
    const settled = run.catch(() => {});
    this.locks.set(name, settled);
    void settled.then(() => { if (this.locks.get(name) === settled) this.locks.delete(name); });
    return run;
  }

  /** Tells `watcher` of key `name`'s renewals from now (one under way already: at once); returns its end. */
  watch(name: string, watcher: RenewalWatcher): () => void {
    const all = this.watchers.get(name) ?? new Set();
    all.add(watcher);
    this.watchers.set(name, all);
    if (this.inFlight.has(name)) watcher.renewing(true);
    return () => { all.delete(watcher); if (!all.size && this.watchers.get(name) === all) this.watchers.delete(name); };
  }

  private tell(name: string, each: (watcher: RenewalWatcher) => void): void {
    for (const watcher of [...this.watchers.get(name) ?? []]) { try { each(watcher); } catch { /* a keeper's failure is never the renewal's */ } }
  }

  /**
   * Asks for a renewal of key `name` (account `accountId`): queued once (asked again meanwhile, it joins), never beside
   * one under way (its outcome wakes the keepers, which ask again if they must).
   */
  request(name: string, accountId: string, ask: RenewalAsk = {}): void {
    if (this.inFlight.has(name)) return;
    const queued = this.asks.get(name);
    if (queued) {
      this.asks.set(name, { ...queued, ...ask, accountId, force: queued.force || ask.force === true });
      return;
    }
    this.asks.set(name, { ...ask, accountId });
    this.queue.push(name);
    this.pump();
  }

  private pump(): void {
    if (this.running) return;
    this.running = (async () => {
      for (let name = this.queue.shift(); name !== undefined; name = this.queue.shift()) {
        const ask = this.asks.get(name);
        this.asks.delete(name);
        if (ask) await this.renew(name, ask).catch(() => {});
      }
    })().finally(() => { this.running = undefined; if (this.queue.length) this.pump(); });
  }

  /**
   * Holds key `name`'s renewals: none is dispatched while held (one booting or queued is given up); an exchange already
   * dispatched goes on and saves, unless `abort` (a confirmed removal) ends it first: its outcome is then never written.
   */
  hold(name: string): RenewalHold {
    this.holds.set(name, (this.holds.get(name) ?? 0) + 1);
    let released = false;
    return {
      abort: () => {
        const entry = this.inFlight.get(name);
        if (entry) { entry.aborted = true; entry.controller.abort(); }
      },
      release: () => {
        if (released) return;
        released = true;
        const left = (this.holds.get(name) ?? 1) - 1;
        if (left > 0) this.holds.set(name, left);
        else this.holds.delete(name);
      },
    };
  }

  /** Every renewal under way or queued has ended (a stop waits: a rotation's tokens may be the only ones until saved). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  /** A failed renewal of key `name` recorded: the next waits longer (30 s doubling, at most 30 min). */
  private failed(name: string, ask: RenewalAsk, usable: boolean): void {
    const count = (this.failures.get(name)?.count ?? 0) + 1;
    const wait = Math.min(this.deps.maxRetryMs ?? 30 * 60_000, (this.deps.retryMs ?? 30_000) * 2 ** (count - 1));
    this.failures.set(name, { count, retryAt: this.now() + wait });
    (ask.log ?? this.deps.log)?.(usable
      ? `Codex subscription refresh failed; its current token stays in use, next try in ${waitWords(wait)}`
      : "Codex subscription refresh failed; its gateway credential was revoked");
  }

  private due(store: ChatgptStore): boolean { return !publishable(store, this.now()) || this.now() >= refreshDueAt(store); }

  private async renew(name: string, ask: { accountId: string } & RenewalAsk): Promise<void> {
    const { accountId } = ask;
    const closed = () => ask.mayRenew?.() === false;
    if (this.held(name) || closed()) return;
    const failing = this.failures.get(name);
    if (failing && this.now() < failing.retryAt && !ask.force) return;
    // Its store as it is now, no lock held: nothing eligible (none, malformed, another account's) boots nothing.
    const snapshot = storeOf(await this.deps.readStore(name).catch(() => undefined), accountId);
    if (!snapshot || !this.due(snapshot)) return;
    // Asked again right before a VM boots for it: none once Household is stopping or the key is held.
    if (this.held(name) || closed()) return;
    const controller = new AbortController();
    const { promise: over, resolve: done } = Promise.withResolvers<void>();
    const entry: InFlight = { accountId, controller, aborted: false, over };
    this.inFlight.set(name, entry);
    this.tell(name, (watcher) => watcher.renewing(true));
    let vm: SigninVm | undefined;
    let sent = false;
    try {
      // Its VM, no lock held: a place, the network's reload, the image and the boot. A removal gives it up at once (a VM
      // that comes after is closed when it does).
      const launched = this.deps.launch(controller.signal);
      const gaveUp = new Promise<undefined>((resolve) => {
        if (controller.signal.aborted) resolve(undefined);
        else controller.signal.addEventListener("abort", () => resolve(undefined), { once: true });
      });
      try { vm = await Promise.race([launched, gaveUp]); } catch {
        if (!controller.signal.aborted && !this.held(name) && !closed()) this.failed(name, ask, publishable(snapshot, this.now()));
        return;
      }
      if (!vm) { void launched.then((late) => late.close()).catch(() => {}); return; }
      const booted = vm;
      await this.lock(name, async () => {
        // A hold prevents dispatch (a removal, or a failed edit while it decides); a stop closes renewals.
        if (controller.signal.aborted || this.held(name) || closed()) return;
        const input = await this.deps.readStore(name).catch(() => undefined);
        const current = storeOf(input, accountId);
        // Gone, malformed, another account's: never sent. Renewed meanwhile (a sign-in anew): nothing to do.
        if (input === undefined || !current) return;
        if (!this.due(current)) { this.failures.delete(name); return; }
        const outcome = await this.deps.exchange(booted, input, {
          still: () => !controller.signal.aborted && !this.held(name) && !closed(),
          signal: controller.signal,
        });
        if (!outcome.dispatched) {
          // Refused right before it ran (a hold, a stop, a removal): no failure. Anything else is one.
          if (!controller.signal.aborted && !this.held(name) && !closed()) this.failed(name, ask, publishable(current, this.now()));
          return;
        }
        sent = true;
        // A confirmed removal ended it: whatever it rotated is never written (core deletes the folder next).
        if (entry.aborted) return;
        const fresh = storeOf(outcome.readBack, accountId);
        if (fresh && outcome.readBack !== input) await this.save(name, input, outcome.readBack!);
        else if (outcome.readBack === undefined) this.deps.log?.(`ChatGPT sign-in '${name}': a renewal may have rotated its token and it could not be read back; if its bots get no answers, sign in again`);
        const after = storeOf(await this.deps.readStore(name).catch(() => undefined), accountId);
        if (!after || this.due(after)) this.failed(name, ask, after !== undefined && publishable(after, this.now()));
        else this.failures.delete(name);
      });
      if (sent && this.deps.cleanup && !(await this.deps.cleanup(booted).catch(() => false))) {
        this.deps.log?.(`ChatGPT sign-in '${name}': its renewal VM's copy of the sign-in could not be cleaned up; the VM is removed now`);
      }
    } finally {
      this.inFlight.delete(name);
      done();
      this.tell(name, (watcher) => watcher.renewing(false));
      this.tell(name, (watcher) => watcher.landed());
      // Its removal outside the store's lock, never waited for here (its place passes on once it is gone).
      if (vm) void vm.close().catch(() => {});
    }
  }

  /**
   * The rotated store written, never over a store changed from outside since it was sent (that one is kept: two sign-ins
   * can't both be right). Tried a few times: the new bytes are the only copy of the rotated token.
   */
  private async save(name: string, input: string, text: string): Promise<void> {
    const tries = this.deps.writeTries ?? 3;
    for (let attempt = 1; ; attempt++) {
      try {
        const now = await this.deps.readStore(name);
        if (now !== input) { this.deps.log?.(`ChatGPT sign-in '${name}': its store changed while it was renewed; the change was kept`); return; }
        await this.deps.writeStore(name, text);
        return;
      } catch {
        if (attempt >= tries) {
          this.deps.log?.(`ChatGPT sign-in '${name}': a renewal rotated its token and it could not be saved; if its bots get no answers, sign in again`);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
      }
    }
  }
}

/** A key the keeper keeps: its name and the account its marker names. */
interface Kept { name: string; accountId: string }

export interface CodexRefreshOptions {
  keys: { name: string; value: string }[];
  /** undefined revokes a previously published credential; `expiresAt` (epoch ms): its usable cutoff. */
  onToken: (name: string, token: string | undefined, expiresAt?: number) => void | Promise<void>;
  /** Fixed diagnostic text only, never exceptions from auth or the VM. */
  log?: (text: string) => void;
  /** A renewal of the key started (`true`) or has its outcome (`false`): `KeeperOptions.renewing`. */
  renewing?: (name: string, underway: boolean) => void;
  /** Whether a renewal may start now (false once Household is stopping): `KeeperOptions.mayRenew`. */
  mayRenew?: () => boolean;
  /** Whether the reload that started it handed its keys over to it: `KeeperOptions.committed`. */
  committed?: Promise<boolean>;
  /** Whether that reload has finished, having committed: `KeeperOptions.reloaded`. No renewal is asked for before. */
  reloaded?: Promise<boolean>;
}

export interface CodexRefreshDependencies {
  /** Key `name`'s store, bounded (`CodexRenewalDeps.readStore`); undefined when there is none. */
  read: (name: string) => Promise<string | undefined>;
  renewals: CodexRenewals;
  now?: () => number;
  /** Maximum time between reads of the stores (a read is a file read: it boots nothing and exchanges nothing). */
  intervalMs?: number;
  /** Runs `run` after `ms` (tests drive a clock of their own); returns its cancel. */
  after?: (ms: number, run: () => Promise<void>) => () => void;
}

/**
 * A generation's keeper of `keys`. Resolves once each key's token is published (or said to be none: a key without a
 * usable one never fails the others). The first look only reads and publishes; every renewal it or a later look asks
 * for waits until the reload that started it has handed its keys over and finished (`reloaded`, else `committed`), and
 * none is asked once that reload failed or was replaced. Tokens go out with their usable cutoff, so their withdrawal
 * never waits for a renewal. A renewal's outcome wakes the keeper to read again.
 */
export async function startCodexRefresh(options: CodexRefreshOptions, deps: CodexRefreshDependencies): Promise<{ stop(): void }> {
  if (options.keys.length === 0) return { stop() {} };
  const { renewals } = deps;
  const now = deps.now ?? Date.now;
  const intervalMs = deps.intervalMs ?? 60_000;
  const after = deps.after ?? ((ms, run) => {
    const timer = setTimeout(() => { void run(); }, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  });
  const unusable = options.keys.filter(({ value }) => !parseSubscriptionMarker(value));
  const keys: Kept[] = options.keys.flatMap(({ name, value }) => {
    const accountId = parseSubscriptionMarker(value);
    return accountId ? [{ name, accountId }] : [];
  });
  let stopped = false;
  let cancel: (() => void) | undefined;
  const published = new Map<string, string | undefined>();
  const publish = async (name: string, store: ChatgptStore | undefined) => {
    const token = store?.accessToken;
    if (stopped || (published.has(name) && published.get(name) === token)) return;
    await options.onToken(name, token, store === undefined ? undefined : store.expiresAt - USABLE_MARGIN_MS);
    published.set(name, token);
  };
  /** The reload that started this keeper has handed its keys over and finished (the first-look rule). */
  const gate = options.reloaded ?? options.committed ?? Promise.resolve(true);
  let opened: boolean | undefined;
  void gate.then((ok) => { opened = ok; }, () => { opened = false; });
  /** Asks for key `kept`'s renewal once the gate is open and while this keeper is current; never inside the first look. */
  const ask = (kept: Kept, force: boolean) => {
    const go = () => { if (!stopped) renewals.request(kept.name, kept.accountId, { force, ...(options.mayRenew ? { mayRenew: options.mayRenew } : {}), ...(options.log ? { log: options.log } : {}) }); };
    if (opened === true) go();
    else if (opened === undefined) void gate.then((ok) => { if (ok) go(); }, () => {});
  };
  /** Each key's renewals as this keeper said them (balanced: its stop ends what it opened). */
  const open = new Map<string, number>();
  const unwatch = keys.map(({ name }) => renewals.watch(name, {
    renewing: (underway) => {
      if (stopped) return;
      const count = open.get(name) ?? 0;
      if (underway) { open.set(name, count + 1); options.renewing?.(name, true); }
      else if (count > 0) { open.set(name, count - 1); options.renewing?.(name, false); }
    },
    landed: () => {
      if (stopped || first) return;
      void update().catch(() => { options.log?.("Codex credential publication failed"); schedule(30_000); });
    },
  }));
  let first = true;
  const schedule = (ms: number) => {
    if (stopped) return;
    cancel?.();
    cancel = after(Math.max(1000, ms), () => update().catch(() => {
      options.log?.("Codex credential publication failed");
      schedule(30_000);
    }));
  };
  const read = async ({ name, accountId }: Kept): Promise<ChatgptStore | undefined> => {
    try { return storeOf(await deps.read(name), accountId); } catch { return undefined; }
  };
  const update = async (): Promise<void> => {
    first = false;
    const stores = new Map<string, ChatgptStore | undefined>();
    for (const kept of keys) if (!renewals.held(kept.name)) stores.set(kept.name, await read(kept));
    if (stopped) return;
    let wake = now() + intervalMs;
    for (const kept of keys) {
      if (renewals.held(kept.name)) continue;
      const store = stores.get(kept.name);
      const usable = store !== undefined && publishable(store, now());
      const due = !usable || now() >= refreshDueAt(store!);
      // Not due (renewed, signed in anew, fixed from outside): nothing failing to wait on any more.
      if (!due) renewals.clearFailure(kept.name);
      const failing = renewals.failure(kept.name);
      // A token this keeper handed out that is unusable now: renewed at once, even during a backoff, before it goes.
      const lapsed = published.get(kept.name) !== undefined && !usable;
      if (due && !renewals.underway(kept.name) && (!failing || now() >= failing.retryAt || lapsed)) {
        ask(kept, lapsed);
      }
      if (failing) wake = Math.min(wake, failing.retryAt);
      if (usable) {
        if (!failing) wake = Math.min(wake, refreshDueAt(store!));
        wake = Math.min(wake, store!.expiresAt - USABLE_MARGIN_MS);
      }
    }
    for (const kept of keys) if (!renewals.held(kept.name)) await publish(kept.name, (() => { const store = stores.get(kept.name); return store && publishable(store, now()) ? store : undefined; })());
    schedule(wake - now());
  };
  for (const { name } of unusable) await publish(name, undefined);
  if (keys.length === 0) return { stop() { stopped = true; } };
  await update();
  return {
    stop() {
      stopped = true;
      cancel?.();
      for (const each of unwatch) each();
      for (const [name, count] of open) for (let i = 0; i < count; i++) options.renewing?.(name, false);
      open.clear();
    },
  };
}
