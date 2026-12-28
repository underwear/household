import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  checkCode, credentialsFile, finishLogin, parseCredentials, parseSigninMarker, renew, SIGNIN_MARKER, SIGNIN_PREFIX, startLogin,
  type ClaudeAccount, type ClaudeCredentials,
} from "./signin";
import type { CodeSignin, CredentialSource, CredentialSourceDeps, LiveCredentialSource, PendingSignin, RenewalHold, SigninPhase, SigninProgress, SigninVm } from "../../core/credential-source";
import { KeyEditRefused, KeyKindChanged, namesSource } from "../../core/credential-source";
import { MAX_TIMER_MS } from "../../core/clock";
import { HouseholdError } from "../../core/errors";

/*
 * Household's Claude sign-ins (`claude-signin:` keys): made by Claude Code in a throwaway VM, kept here, renewed by
 * Claude Code in another throwaway VM before each 8-hour token runs out, and published to the gateway as they change.
 * One sign-in has one keeper: every renewal kills the tokens before it, so nothing else may hold them.
 */

/**
 * What a sign-in VM may reach: Claude's sign-in and token hosts (Claude Code's own OAuth: platform.claude.com's
 * token endpoint, api.anthropic.com's profile), nothing else. Tunnelled, never intercepted: Household reads nothing.
 */
export const SIGNIN_HOSTS = ["platform.claude.com", "api.anthropic.com", "claude.ai", "claude.com"].map((host) => ({ host, port: 443 }));

/** What the owner sees of a sign-in: whose it is and until when. */
export interface ClaudeSigninInfo extends ClaudeAccount {
  /** When its current token runs out (renewed well before), and when the sign-in itself ends (epoch ms). */
  expiresAt: number;
  endsAt?: number;
  renewedAt?: number;
}

const NAME = /^[a-z][a-z0-9-]{0,62}$/;

async function plainFolder(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw new HouseholdError("Claude sign-ins must be kept in a plain folder");
  await chmod(path, 0o700);
}

/** Writes `file` whole or not at all (a renewal's tokens are the only live ones: half a file would lose them). */
async function atomic(file: string, content: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
  try { await rename(temporary, file); } catch (error) { await rm(temporary, { force: true }); throw error; }
}

export class SigninStore {
  constructor(private readonly root: string) {}

  folder(name: string): string {
    if (!NAME.test(name)) throw new HouseholdError(`invalid key name '${name}'`);
    return join(this.root, name);
  }

  async save(name: string, credentials: ClaudeCredentials, account: ClaudeAccount, renewedAt?: number): Promise<void> {
    await plainFolder(this.root);
    const folder = this.folder(name);
    await plainFolder(folder);
    await atomic(join(folder, "credentials.json"), credentialsFile(credentials));
    await atomic(join(folder, "account.json"), `${JSON.stringify({ ...account, ...(renewedAt ? { renewedAt } : {}) }, null, 2)}\n`);
  }

  /** A renewal's tokens, saved the moment Claude Code has them (the ones before are dead already). */
  async saveCredentials(name: string, credentials: ClaudeCredentials, renewedAt: number): Promise<void> {
    const folder = this.folder(name);
    await atomic(join(folder, "credentials.json"), credentialsFile(credentials));
    try {
      const account = JSON.parse(await readFile(join(folder, "account.json"), "utf8"));
      await atomic(join(folder, "account.json"), `${JSON.stringify({ ...account, renewedAt }, null, 2)}\n`);
    } catch { /* whose it is stays as it was said */ }
  }

  async credentials(name: string): Promise<ClaudeCredentials> {
    let text: string;
    try { text = await readFile(join(this.folder(name), "credentials.json"), "utf8"); } catch { throw new HouseholdError(`key '${name}': its Claude sign-in is missing; sign in again`); }
    return parseCredentials(text);
  }

  async info(name: string): Promise<ClaudeSigninInfo | undefined> {
    try {
      const account = JSON.parse(await readFile(join(this.folder(name), "account.json"), "utf8")) as ClaudeAccount & { renewedAt?: number };
      const credentials = await this.credentials(name);
      return { ...account, expiresAt: credentials.expiresAt, ...(credentials.refreshTokenExpiresAt ? { endsAt: credentials.refreshTokenExpiresAt } : {}) };
    } catch {
      return undefined;
    }
  }

  /** `info`, read now (two small files): for the key list, which is built in one go. */
  infoNow(name: string): ClaudeSigninInfo | undefined {
    try {
      const folder = this.folder(name);
      const account = JSON.parse(readFileSync(join(folder, "account.json"), "utf8")) as ClaudeAccount & { renewedAt?: number };
      const credentials = parseCredentials(readFileSync(join(folder, "credentials.json"), "utf8"));
      return { ...account, expiresAt: credentials.expiresAt, ...(credentials.refreshTokenExpiresAt ? { endsAt: credentials.refreshTokenExpiresAt } : {}) };
    } catch {
      return undefined;
    }
  }

  async remove(name: string): Promise<void> { await rm(this.folder(name), { recursive: true, force: true }); }
}

/**
 * What every keeper of Household's sign-ins shares, across reloads (each makes a keeper of its own): one job per key
 * at a time (a renewal, a new sign-in's save, a removal: two renewals would find each other's tokens dead), when a
 * key that failed may be tried again, and the keys whose renewal came back for another account (never published
 * until signed in again).
 */
export class SigninState {
  private readonly locks = new Map<string, Promise<unknown>>();
  readonly retryAt = new Map<string, number>();
  readonly foreign = new Set<string>();
  /** Keys whose renewals a removal's deletion holds (`hold`), each with how many holds; none starts while held. */
  private readonly holds = new Map<string, number>();
  /**
   * Each key's renewals under way, whichever keeper started them (one at a time per sign-in: its organization): how to
   * end each (its VM waited for, booting, or running: a hold's `abort` ends them all), and when it is over.
   */
  private readonly renewing = new Map<string, Set<{ org: string; stop: () => void; over: Promise<void> }>>();

  /** Whether key `key`'s renewals are held (a removal is deleting its sign-in). */
  held(key: string): boolean { return (this.holds.get(key) ?? 0) > 0; }

  /**
   * When key `key`'s renewal of the sign-in of organization `org` under way is over, if one is (a later keeper waits for
   * it, then looks again). One of another sign-in under that name (a removed key's) is never waited for.
   */
  renewal(key: string, org: string): Promise<void> | undefined {
    for (const entry of this.renewing.get(key) ?? []) if (entry.org === org) return entry.over;
    return undefined;
  }

  /** Key `key`'s renewal of organization `org`'s sign-in runs, ended by `stop`, until the returned function is called. */
  running(key: string, stop: () => void, org = ""): () => void {
    const { promise: over, resolve } = Promise.withResolvers<void>();
    const entry = { org, stop, over };
    const all = this.renewing.get(key) ?? new Set();
    all.add(entry);
    this.renewing.set(key, all);
    return () => {
      all.delete(entry);
      if (!all.size && this.renewing.get(key) === all) this.renewing.delete(key);
      resolve();
    };
  }

  /**
   * Holds key `key`'s renewals for its deletion: `abort` ends the one under way (waiting for a VM's place, booting, or
   * running: its VM closed); `release` lets them start again.
   */
  hold(key: string): RenewalHold {
    this.holds.set(key, (this.holds.get(key) ?? 0) + 1);
    let released = false;
    return {
      abort: () => { for (const entry of [...this.renewing.get(key) ?? []]) entry.stop(); },
      release: () => {
        if (released) return;
        released = true;
        const left = (this.holds.get(key) ?? 1) - 1;
        if (left > 0) this.holds.set(key, left);
        else this.holds.delete(key);
      },
    };
  }

  /** Runs `job` for `key` once the one before it ended. */
  lock<T>(key: string, job: () => Promise<T>): Promise<T> {
    const before = this.locks.get(key) ?? Promise.resolve();
    const run = before.then(job, job);
    const settled = run.catch(() => {});
    this.locks.set(key, settled);
    void settled.then(() => { if (this.locks.get(key) === settled) this.locks.delete(key); });
    return run;
  }

  /** Every job under way ended (a shutdown waits: a renewal's tokens are the only live ones until saved). */
  async idle(): Promise<void> { await Promise.allSettled([...this.locks.values()]); }

  /** A new sign-in: tried at once again, published again. */
  reset(key: string): void { this.retryAt.delete(key); this.foreign.delete(key); }
}

/*
 * How far a sign-in's start has got (`SigninPhase`): getting the VM's image (the first one downloads it, over a
 * gigabyte), booting the VM, then Claude Code's own login giving its link.
 */
const SIGNIN_TTL_MS = 10 * 60_000;

/** Sign-ins under way and done: each in its own throwaway VM, the code typed back into Claude Code's own login. */
export class ClaudeSignins implements CodeSignin {
  private readonly pending = new Map<string, PendingSignin & { vm: SigninVm; timer: ReturnType<typeof setTimeout> }>();
  /** Starts under way, one per key: a second start joins it (a click again, a page opened again), never a second VM. */
  private readonly starting = new Map<string, { promise: Promise<PendingSignin>; progress: SigninProgress; cancelled: boolean }>();

  constructor(private readonly deps: {
    store: SigninStore;
    state: SigninState;
    /** Boots a sign-in VM; `progress` hears each phase as it begins. */
    launch(progress?: (phase: SigninPhase) => void): Promise<SigninVm>;
    /** Why key `name` cannot become a sign-in (it is another kind of key), before a VM boots; undefined: it can. */
    refuse?(name: string): Promise<string | undefined>;
    /**
     * Saves key `name` as this sign-in (`claude-signin:<org>`) in household.yaml, replacing one of that name: under the
     * key's lock, in one step with its data (a removal's deletion never runs between the two).
     */
    saveKey(name: string, value: string, account: ClaudeAccount): Promise<void>;
    /** The key just saved takes effect (a reload), after the lock; absent: the caller sees to it. */
    apply?(): Promise<void>;
    /** Why nothing of key `name` may be written now (a removed key of that name still being deleted): its words. */
    removing?(name: string): string | undefined;
    now?: () => number;
  }) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }

  /**
   * Boots a VM, starts Claude Code's login in it and gives the link to open; the VM waits up to 10 minutes. A start
   * for a key whose start is under way joins it; one for a key with a link out ends that sign-in and makes a new one.
   */
  async start(key: string): Promise<PendingSignin> {
    this.deps.store.folder(key); // the name, checked before a VM boots
    // A removed key of that name still being deleted: refused before anything boots (and again as it saves).
    const removing = this.deps.removing?.(key);
    if (removing) throw new HouseholdError(removing);
    const under = this.starting.get(key);
    if (under) { under.cancelled = false; return under.promise; }
    const at = this.now();
    const entry = { progress: { phase: "booting" as SigninPhase, since: at, startedAt: at }, cancelled: false } as { promise: Promise<PendingSignin>; progress: SigninProgress; cancelled: boolean };
    entry.promise = this.boot(key, entry).finally(() => { if (this.starting.get(key) === entry) this.starting.delete(key); });
    this.starting.set(key, entry);
    return entry.promise;
  }

  private async boot(key: string, entry: { progress: SigninProgress; cancelled: boolean }): Promise<PendingSignin> {
    const refused = await this.deps.refuse?.(key);
    if (refused) throw new HouseholdError(refused);
    for (const each of [...this.pending.values()]) if (each.key === key) await this.cancel(each.id);
    const phase = (next: SigninPhase) => { if (entry.progress.phase !== next) entry.progress = { ...entry.progress, phase: next, since: this.now() }; };
    const vm = await this.deps.launch(phase);
    let url: string;
    try {
      if (entry.cancelled) throw new HouseholdError("The sign-in was cancelled");
      phase("login");
      url = await startLogin(vm.exec);
      if (entry.cancelled) throw new HouseholdError("The sign-in was cancelled");
    } catch (error) { await vm.close().catch(() => {}); throw error; }
    const id = randomUUID();
    const timer = setTimeout(() => void this.cancel(id), SIGNIN_TTL_MS);
    timer.unref?.();
    const signin = { id, key, url, startedAt: this.now(), vm, timer };
    this.pending.set(id, signin);
    return { id, key, url, startedAt: signin.startedAt };
  }

  /** How far key `key`'s start has got, while it is under way. */
  progress(key: string): SigninProgress | undefined { return this.starting.get(key)?.progress; }

  /** Types the person's code into the waiting login; saves the sign-in and its key; ends the VM either way. */
  async finish(id: string, code: string): Promise<ClaudeAccount> {
    const signin = this.pending.get(id);
    if (!signin) throw new HouseholdError("That sign-in has ended (10 minutes, or Household restarted): start it again");
    checkCode(code); // a typo keeps the link
    this.pending.delete(id);
    clearTimeout(signin.timer);
    let login: Awaited<ReturnType<typeof finishLogin>>;
    try {
      login = await finishLogin(signin.vm.exec, code);
    } finally {
      // The VM is done once Claude Code has the tokens: it goes now, not after the reload that saving the key starts.
      await signin.vm.close().catch(() => {});
    }
    const { credentials, account } = login;
    // After any renewal of the sign-in it replaces (that one would rotate these tokens away), and as one step under the
    // key's lock: its data and its key saved together, refused while a removed key of that name is still being deleted
    // (that deletion runs under the same lock: never between the two, p6-design.md §4.11).
    await this.deps.state.lock(signin.key, async () => {
      const removing = this.deps.removing?.(signin.key);
      if (removing) throw new HouseholdError(removing);
      await this.deps.store.save(signin.key, credentials, account, this.now());
      this.deps.state.reset(signin.key);
      await this.deps.saveKey(signin.key, `${SIGNIN_PREFIX}${account.orgId}`, account);
    });
    // Saved either way: a reload that fails says so in the log, not as a failed sign-in.
    await this.deps.apply?.().catch(() => {});
    return account;
  }

  /** The sign-in of key `key` waiting for its code, if one is (the newest: starting one ends the one before). */
  waitingFor(key: string): PendingSignin | undefined {
    for (const each of this.pending.values()) if (each.key === key) return { id: each.id, key: each.key, url: each.url, startedAt: each.startedAt };
    return undefined;
  }

  async cancel(id: string): Promise<void> {
    const signin = this.pending.get(id);
    if (!signin) return;
    this.pending.delete(id);
    clearTimeout(signin.timer);
    await signin.vm.close().catch(() => {});
  }

  /**
   * Ends key `key`'s sign-in, whether its link is out or its VM is still on the way (that VM goes as soon as it is
   * up, unless a start joins it meanwhile): a page left half-way leaves no VM behind.
   */
  async cancelKey(key: string): Promise<void> {
    const under = this.starting.get(key);
    if (under) under.cancelled = true;
    for (const each of [...this.pending.values()]) if (each.key === key) await this.cancel(each.id);
  }

  async stop(): Promise<void> {
    for (const each of this.starting.values()) each.cancelled = true;
    await Promise.all([...this.pending.keys()].map((id) => this.cancel(id)));
  }
}

/** Renew this long before a token runs out: a VM boot and Claude's answer fit many times over. */
const RENEW_BEFORE_MS = 90 * 60_000;
const RETRY_MS = 5 * 60_000;

export interface ClaudeRefreshOptions {
  keys: { name: string; value: string }[];
  /** A key's current token for the gateway, until `expiresAt`; undefined when it has none any more (the sign-in ended). */
  onToken(name: string, token: string | undefined, expiresAt?: number): void | Promise<void>;
  /** Fixed text only: never what Claude or the VM said, which could carry a token. */
  log?(text: string): void;
  /** A renewal of the key started (`true`) or has its outcome (`false`): `KeeperOptions.renewing`. */
  renewing?(name: string, underway: boolean): void;
  /** The key has no token, and none comes until it is signed in again: `KeeperOptions.ended`. */
  ended?(name: string): void;
  /** Whether a renewal may start now (false once Household is stopping): `KeeperOptions.mayRenew`. */
  mayRenew?(): boolean;
  /** Whether the reload that started it handed its keys over to it: `KeeperOptions.committed`. */
  committed?: Promise<boolean>;
  /** Whether that reload has finished, having committed: `KeeperOptions.reloaded`. A renewal's VM waits for it. */
  reloaded?: Promise<boolean>;
}

/** A renewal not started because Household is stopping (`mayRenew`): no failure, and nothing to schedule. */
class RenewalsClosed extends Error {}

/**
 * Keeps `keys` (sign-ins) fresh: each token published as it is, renewed in a VM 90 minutes before it runs out, one job
 * per key at a time (`state`), a failed one tried again in 5 minutes whichever keeper looks, an ended one only
 * looked at hourly. A token is withdrawn when it runs out, and one this keeper published that ran out during a backoff
 * is renewed at once (`Keeper`). No renewal starts before the reload that started it has handed its keys over and
 * finished (`reloaded`, the contract's first-look rule), whichever timer reaches one, and none when that reload failed
 * or was replaced (its successor looks again): the first look runs inside a network reload, and a renewal's VM needs
 * one of its own, refused while that reload runs. A token's expiry and withdrawal never wait for that. Resolves once
 * every key's token is published (or said to be none).
 */
export async function startClaudeRefresh(options: ClaudeRefreshOptions, deps: { store: SigninStore; state: SigninState; launch(signal?: AbortSignal): Promise<SigninVm>; now?: () => number }): Promise<{ stop(): void }> {
  const { store, state } = deps;
  const now = deps.now ?? Date.now;
  const keys = options.keys.filter(({ value }) => parseSigninMarker(value));
  let stopped = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (ms: number, job: () => Promise<void>) => {
    if (stopped) return;
    // One due further ahead than a timer can wait looks again then (`keep` re-arms it), never at once.
    const timer = setTimeout(() => { timers.delete(timer); void job(); }, Math.min(MAX_TIMER_MS, Math.max(1000, ms)));
    timer.unref?.();
    timers.add(timer);
  };
  /**
   * Whether the reload that started this keeper handed its keys over to it and finished: no renewal starts before (its
   * VM would be refused while that reload runs). `committed` alone is the handover, which comes before the reload ends.
   */
  const handedOver = options.reloaded ?? options.committed ?? Promise.resolve(true);
  /** What this keeper last published of each key. */
  const held = new Map<string, string | undefined>();
  const publish = async (name: string, token: string | undefined, expiresAt?: number) => {
    if (stopped) return;
    await options.onToken(name, token, token === undefined ? undefined : expiresAt);
    held.set(name, token);
  };
  const usable = (name: string, credentials: ClaudeCredentials | undefined) =>
    credentials && !state.foreign.has(name) && credentials.expiresAt > now() ? credentials.accessToken : undefined;
  /** How long until the token goes (it is withdrawn then, and a renewal tried at once), at most `ms`. */
  const within = (ms: number, credentials: ClaudeCredentials | undefined) =>
    credentials && credentials.expiresAt > now() ? Math.min(ms, credentials.expiresAt - now()) : ms;

  /**
   * Key `name`'s renewal. Its lock is held only to look at the store and for the exchange and its write, never while a
   * VM waits for a place, an image, a boot or its removal: a removed key's deletion (which takes that lock, and ends the
   * renewal through its hold) never waits for those. A VM that comes after the renewal was ended is closed when it does
   * (its place and removal are core's utility VMs' to track). Before a VM boots, under the lock: none once this keeper
   * has ended (its harness turned off, a reload's successor in force), and none during a failed renewal's backoff
   * (`backoff`: unless its token ran out, which is renewed at once); `stopped` or `backoff` then. A failure is recorded
   * (the shared backoff) before whoever waits on it is let go. An exchange already under way is never cut by these.
   */
  const renewKey = async (name: string, org: string, progress: { handedIn: boolean }, backoff: boolean): Promise<"done" | "stopped" | "backoff"> => {
    const cancel = new AbortController();
    let vm: SigninVm | undefined;
    let done: (() => void) | undefined;
    // One renewal of a key at a time, whichever keeper (a later one, after a reload) asks: one under way is waited for,
    // then the store looked at again. This one is registered before the lock goes, so none starts beside it.
    for (;;) {
      const before = state.renewal(name, org);
      if (before) await before;
      const looked = await state.lock(name, async () => {
        if (state.renewal(name, org)) return "again" as const;
        // Its deletion holds it (the key was removed): nothing is renewed, nothing written.
        if (state.held(name)) return undefined;
        // This keeper ended while it waited for the renewal before (turned off, replaced): it boots nothing.
        if (stopped) return "stopped" as const;
        // That renewal failed (its backoff recorded before it let this one go): none until the backoff ends.
        if (backoff && (state.retryAt.get(name) ?? 0) > now()) return "backoff" as const;
        const current = await store.credentials(name); // gone (the key was removed): nothing to renew
        if (current.expiresAt - now() >= RENEW_BEFORE_MS) return undefined; // renewed meanwhile
        // Asked right before the VM that will rotate the tokens boots: none once Household is stopping.
        if (options.mayRenew?.() === false) throw new RenewalsClosed();
        // Held while the store was read (a removal began then, its abort finding nothing yet to end): nothing starts.
        if (state.held(name)) return undefined;
        done = state.running(name, () => { cancel.abort(); if (vm) void vm.close().catch(() => {}); }, org);
        return current;
      });
      if (looked === "again") continue;
      if (looked === "stopped" || looked === "backoff") return looked;
      if (!looked) return "done";
      break;
    }
    const launched = deps.launch(cancel.signal);
    const ended = new Promise<never>((_, reject) => {
      const quit = () => reject(new RenewalsClosed());
      if (cancel.signal.aborted) quit();
      else cancel.signal.addEventListener("abort", quit, { once: true });
    });
    ended.catch(() => {});
    let failed = false;
    try {
      try { vm = await Promise.race([launched, ended]); } catch (error) {
        void launched.then((late) => late.close()).catch(() => {});
        if (cancel.signal.aborted) return "done";
        throw error;
      }
      if (cancel.signal.aborted) return "done";
      const booted = vm;
      // The exchange and its write, under the key's lock: a removal's deletion waits for these alone.
      await state.lock(name, async () => {
        // A stop or a removal that began while the VM booted: it closes unused, the refresh token never handed in.
        if (options.mayRenew?.() === false) throw new RenewalsClosed();
        if (state.held(name) || cancel.signal.aborted) return;
        const current = await store.credentials(name);
        if (current.expiresAt - now() >= RENEW_BEFORE_MS) return; // renewed meanwhile (another keeper's)
        progress.handedIn = true;
        const account = await renew(booted.exec, current, (fresh) => store.saveCredentials(name, fresh, now()));
        // Tokens for another account would hand the bots someone else's connectors: kept, never published.
        if (account && account.orgId !== org) { state.foreign.add(name); throw new Error("another account"); }
      });
      return "done";
    } catch (error) {
      failed = !(error instanceof RenewalsClosed) && !cancel.signal.aborted;
      throw error;
    } finally {
      // A failure's backoff, shared by every keeper of the key, recorded before a renewal waiting on this one is let go.
      if (failed) state.retryAt.set(name, now() + RETRY_MS);
      done?.();
      // Its VM's removal outside the lock: waited for by this renewal alone, never when it was ended.
      if (vm && cancel.signal.aborted) void vm.close().catch(() => {});
      else if (vm) await vm.close().catch(() => {});
    }
  };

  const keep = async (name: string, org: string, first: boolean): Promise<void> => {
    if (stopped) return;
    const progress = { handedIn: false };
    // Its renewal said under way until all of it is over, its failure's line too: a stop waits for that (`renewing`).
    let renewing = false;
    try {
      let credentials = await store.credentials(name);
      const ended = credentials.refreshTokenExpiresAt !== undefined && credentials.refreshTokenExpiresAt <= now();
      const due = credentials.expiresAt - now() < RENEW_BEFORE_MS && !ended && !state.foreign.has(name);
      const wait = (state.retryAt.get(name) ?? 0) - now();
      // A token this keeper published that ran out during a backoff: withdrawn, and renewed at once.
      const lapsed = held.get(name) !== undefined && !usable(name, credentials);
      if (due && (first || (wait > 0 && !lapsed))) {
        await publish(name, usable(name, credentials), credentials.expiresAt);
        // Looked at again when the backoff ends or the token runs out (it is withdrawn then), whichever comes first,
        // from their absolute times: never later for an apply that took long.
        later(Math.max(0, within((state.retryAt.get(name) ?? 0) - now(), credentials)), () => keep(name, org, false));
        return;
      }
      // The first-look rule: no renewal before the reload this keeper runs in has handed its keys over and finished; none
      // at all once that reload failed or was replaced (this keeper is being stopped). What it staged meanwhile runs out
      // on its own.
      if (due && !(await handedOver)) return;
      if (stopped) return;
      if (due) { options.renewing?.(name, true); renewing = true; }
      // A token that ran out goes once its renewal is under way: meanwhile requests wait for the new one (held, not
      // refused at once), never take the dead one.
      if (due && held.get(name) !== undefined && !usable(name, credentials)) await publish(name, undefined);
      if (due) {
        const outcome = await renewKey(name, org, progress, !lapsed);
        // Its key removed meanwhile (its deletion holds it), or this keeper ended: nothing more of this keeper's for it.
        if (state.held(name) || outcome === "stopped") return;
        if (outcome === "backoff") {
          // Another keeper's renewal of it failed meanwhile: looked at again when its backoff ends (or the token runs out).
          await publish(name, usable(name, credentials), credentials.expiresAt);
          later(Math.max(0, within((state.retryAt.get(name) ?? 0) - now(), credentials)), () => keep(name, org, false));
          return;
        }
        state.retryAt.delete(name);
        credentials = await store.credentials(name);
      }
      await publish(name, usable(name, credentials), credentials.expiresAt);
      if (ended || state.foreign.has(name)) {
        if (!usable(name, credentials)) {
          options.ended?.(name);
          options.log?.(`Claude sign-in '${name}' has ended: its bots get no answers from Claude until it is signed in again (house key signin claude-signin ${name})`);
        }
        later(within(60 * 60_000, credentials), () => keep(name, org, false));
      } else {
        later(credentials.expiresAt - RENEW_BEFORE_MS - now(), () => keep(name, org, false));
      }
    } catch (error) {
      // The key is being removed (its deletion holds it): its renewal was the removal's to end, nothing to say.
      if (state.held(name)) return;
      const ending = stopped || options.mayRenew?.() === false;
      // Household is stopping, or this keeper ended (its harness turned off, a reload's successor in force) before the
      // refresh token went in: nothing was handed in, nothing to schedule, no failure to say.
      if (error instanceof RenewalsClosed || (ending && !progress.handedIn)) return;
      if (ending) {
        // One that had handed its refresh token in and failed all the same is said, whatever ended its keeper meanwhile:
        // the old tokens may be dead. Nothing is scheduled here (a successor, or the next start, looks again).
        const stored = await store.credentials(name).catch(() => undefined);
        options.log?.(usable(name, stored)
          ? `Claude sign-in '${name}': renewal failed; its token holds for now`
          : `Claude sign-in '${name}' has no live token: its bots get no answers from Claude until it is renewed (or sign in again: house key signin claude-signin ${name})`);
        return;
      }
      state.retryAt.set(name, now() + RETRY_MS);
      // A token still alive goes on being used until it runs out; renewal is tried again meanwhile.
      const stored = await store.credentials(name).catch(() => undefined);
      const alive = usable(name, stored);
      await publish(name, alive, stored?.expiresAt);
      options.log?.(alive
        ? `Claude sign-in '${name}': renewal failed; its token holds for now, retrying in 5 minutes`
        : `Claude sign-in '${name}' has no live token: its bots get no answers from Claude; retrying in 5 minutes (or sign in again: house key signin claude-signin ${name})`);
      later(within(RETRY_MS, alive ? stored : undefined), () => keep(name, org, false));
    } finally {
      if (renewing) options.renewing?.(name, false);
    }
  };

  await Promise.all(keys.map(({ name, value }) => keep(name, parseSigninMarker(value)!, true)));
  return { stop() { stopped = true; for (const timer of timers) clearTimeout(timer); timers.clear(); } };
}

/** Household's Claude sign-ins, as their harness declares them. */
export const claudeSignin: CredentialSource = {
  id: "claude-signin",
  // Its harness, as a literal: its keepers are found by it, and only it may use this source until P6.2; the image its
  // VMs boot is `utility`'s, from the bundled manifest and the lock, whatever that harness's state (until P6.8 moves
  // this declaration into the source's own manifest).
  harness: "claude-code-tmux",
  marker: SIGNIN_MARKER,
  provider: "anthropic",
  service: "Claude",
  // One folder per key (`<key>/credentials.json`, `<key>/account.json`).
  folder: "claude-auth",
  vmHosts: SIGNIN_HOSTS,
  // Only what the work needs goes out: no telemetry, no update checks.
  utility: { image: "claude-code-tmux", home: "/home/agent", env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" } },
  connect: "code",
  about: [
    "Your bots can use this Claude account's connectors (Drive, Jira…), as that account.",
    "Household keeps it fresh; about once a month Claude ends it and Household asks you to sign in again.",
    "It's Household's own sign-in: your Claude on this computer stays as it is.",
  ],
  setup: { keyName: "claude", recommended: true, connectors: "claude.ai connectors", description: "Pro, Max or Team. Your bots also get this account's claude.ai connectors. Sign in again about once a month." },
  // Claude ends a sign-in about a month after it was made: its bots' chats hear of it in its last days.
  remindDays: 5,
  backup: { kind: "excluded", label: "Claude sign-in", why: "each renewal (every few hours) kills the tokens before it, so a copy is dead within hours" },
  start: startClaudeSignins,
};

/** The sign-ins started: their store, their one job per key at a time, the sign-ins under way and their keeper. */
function startClaudeSignins(deps: CredentialSourceDeps): LiveCredentialSource {
  const store = new SigninStore(deps.root);
  const state = new SigninState();
  const launch = (mode: "signin" | "renew", progress?: (phase: SigninPhase) => void, signal?: AbortSignal): Promise<SigninVm> =>
    deps.launch ? deps.launch(mode, progress, signal) : Promise.reject(new HouseholdError("this Household boots no sign-in VMs here"));
  const signins = new ClaudeSignins({
    store,
    state,
    launch: (progress) => launch("signin", progress),
    // A sign-in may replace only a sign-in: never quietly another kind of key (and its bots' harness with it).
    refuse: async (name) => {
      const existing = await deps.keys.find(name);
      return existing && !namesSource(claudeSignin, existing) ? `key '${name}' exists and is not a Claude sign-in: choose another name` : undefined;
    },
    ...(deps.removing ? { removing: (name: string) => deps.removing!(name) } : {}),
    // Under the key's lock (`finish`): decided add or update there, from household.yaml as it is then. A new key the
    // config definitely refused (`KeyEditRefused`) leaves none of its data behind; one that may have been added
    // (`KeyEditUncertain`) or was (a failure after its write) keeps its data: never a key in household.yaml without it.
    saveKey: async (name, value, account) => {
      const fields = { provider: claudeSignin.provider, value, note: `Claude sign-in: ${[account.email, account.orgName].filter(Boolean).join(" · ")}` };
      const existing = await deps.keys.find(name);
      // A key put under its name while it waited (a pasted one): never replaced; nothing of the sign-in is left.
      if (existing && !namesSource(claudeSignin, existing)) { await store.remove(name).catch(() => {}); throw new KeyKindChanged(name); }
      if (existing) {
        try { await deps.keys.update(name, fields, (current) => namesSource(claudeSignin, current)); }
        catch (error) { if (error instanceof KeyKindChanged) await store.remove(name).catch(() => {}); throw error; }
        return;
      }
      try { await deps.keys.add(name, fields); } catch (error) {
        if (error instanceof KeyEditRefused) await store.remove(name).catch(() => {});
        throw error;
      }
    },
    ...(deps.apply ? { apply: () => deps.apply!() } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });
  return {
    refresh: (options) => startClaudeRefresh(options, { store, state, launch: (signal) => launch("renew", undefined, signal), ...(deps.now ? { now: deps.now } : {}) }),
    // Only for the organization the key's marker names (a stale folder of that name is no one's to show).
    info: (key, value) => {
      const info = store.infoNow(key);
      return info && value !== undefined && info.orgId !== parseSigninMarker(value) ? undefined : info;
    },
    mint: { kind: "code", flow: signins },
    // Under its lock: after any renewal of it, never between a sign-in's save of its data and of its key.
    forget: (key) => state.lock(key, () => (deps.removeKey ? deps.removeKey(key) : store.remove(key))),
    hold: (key) => state.hold(key),
    idle: () => state.idle(),
    stop: () => signins.stop(),
  };
}
