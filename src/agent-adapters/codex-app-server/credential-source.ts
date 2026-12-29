import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { parseChatgptStore, parseSubscriptionMarker, publishable, STORE_MAX_BYTES, SUBSCRIPTION_MARKER, SUBSCRIPTION_PREFIX } from "./auth";
import { vmDeviceLogin } from "./vm-login";
import { CodexRenewals, startCodexRefresh } from "./renewals";
import { vmCleanup, vmExchange } from "./vm-renew";
import { KeyEditRefused, KeyEditUncertain, KeyKindChanged, type CredentialKeys, type CredentialSource, type CredentialSourceDeps, type DeviceLogin, type Keeper, type LiveCredentialSource, type SigninInfo, type SigninPhase, type SigninVm } from "../../core/credential-source";
import { HouseholdError } from "../../core/errors";
import { assertName } from "../../core/names";

/**
 * What older builds left beside the stores (P6.4a H8): sign-in attempts never promoted (`.signin-XXXXXX`, removed whole,
 * whatever is in them), and the host refresher's scratch in a key's folder (`.household-auth-refresh-XXXXXX`, its store
 * copy at `home/auth.json`). Codex could replace the scratch's link with the newly rotated store before the host moved it
 * back, so a crash there could leave the only live refresh token: a distinct copy is kept, renamed once.
 */
const LEGACY = {
  attempts: /^\.signin-[A-Za-z0-9]{6}$/,
  scratch: /^\.household-auth-refresh-[A-Za-z0-9]{6}$/,
  store: "auth.json",
  scratchStore: ["home", "auth.json"],
  keptPrefix: ".household-auth-kept-",
  max: STORE_MAX_BYTES,
};

/*
 * Household's ChatGPT subscriptions (`codex-chatgpt:` keys): Household's own Codex signs in (a device code) into an
 * auth store of Household's, one per key beside the config; Codex renews it in a throwaway VM of the Codex image
 * (renewals.ts, vm-renew.ts); the gateway gets its current token. The stores go into backups: their refresh tokens
 * renew them after a restore.
 */

/**
 * What the sign-in VMs may reach: measured offline against the real Codex (P6.4a, M6), each host removed in turn. A
 * renewal's exchange and a device sign-in both need auth.openai.com alone; chatgpt.com only lets Codex's account/read
 * say it succeeded, which Household doesn't rely on (it judges by the stored result). Tunnelled, never intercepted.
 */
export const CODEX_SIGNIN_HOSTS = [{ host: "auth.openai.com", port: 443 }];

/** One job of a store at a time (a renewal's exchange and write, a sign-in's promotion, a removal's deletion). */
export type StoreLock = <T>(name: string, job: () => Promise<T>) => Promise<T>;

/** The key named `name` now, refused when it is another kind than a ChatGPT sign-in (never quietly replaced). */
async function subscriptionKey(keys: CredentialKeys, name: string) {
  const existing = await keys.find(name);
  if (existing && (existing.provider !== "openai" || !parseSubscriptionMarker(existing.value))) {
    throw new HouseholdError(`key '${name}' already exists: choose another name for the subscription`);
  }
  return existing;
}

async function saveSubscription(keys: CredentialKeys, name: string, accountId: string, note: string, existing: { note?: string } | undefined, still: () => boolean) {
  const fields = { provider: "openai", value: `${SUBSCRIPTION_PREFIX}${accountId}`, note: existing?.note ?? note };
  // Never over another kind of key put under its name meanwhile, nor once its name was removed (both asked again under
  // the config's lock).
  if (existing) await keys.update(name, fields, (current) => current.provider === "openai" && parseSubscriptionMarker(current.value) !== undefined, still);
  else await keys.add(name, fields, still);
}

/**
 * What a device sign-in's owner is told when it fails: its own fixed words only (`SigninFailed`), never an error's
 * message from elsewhere (a config path, say: the owner's log has the cause).
 */
export class SigninFailed extends HouseholdError {}
const replaced = () => new SigninFailed("this ChatGPT sign-in ended (replaced, cancelled, its key removed, or Household stopping); no key was saved");
const NOT_FINISHED = "the ChatGPT sign-in did not finish; no key was saved";
/** Any failure as the owner may read it: a sign-in's own words, the key edits' fixed ones, else the fixed fallback. */
const safely = (error: unknown, fallback: string): SigninFailed =>
  error instanceof SigninFailed ? error
    : error instanceof KeyKindChanged || error instanceof KeyEditRefused || error instanceof KeyEditUncertain ? new SigninFailed(error.message)
      : new SigninFailed(fallback);

/**
 * A device sign-in attempt of a key (P6.4b H6), registered before anything of it is awaited: ended (`cancel`) by a newer
 * attempt's replacement, a cancel, a confirmed removal of its key or Household's stop, unless it has started saving
 * (`cancel` says false then: too late, its outcome still comes). A removal of its key's name marks it `removed`
 * whatever it is doing, saving included: its save's config edit, under the config's lock, then publishes nothing.
 */
export interface LoginAttempt {
  readonly id: string;
  cancelled: boolean;
  saving: boolean;
  removed: boolean;
  readonly controller: AbortController;
  vm?: SigninVm;
  cancel(): boolean;
}

/** The device sign-in attempts of one live source: one per key at a time, all ended at the stop's signal. */
export class DeviceAttempts {
  private readonly byKey = new Map<string, LoginAttempt>();
  /** The saves under way (from the store's lock to the key written): a stop waits for them, bounded (H3). */
  private readonly saves = new Set<Promise<void>>();
  private closed = false;

  /** Key `name`'s attempt, registered at once (synchronously); refused while another not cancelled is under way, or once stopping. */
  begin(name: string): LoginAttempt {
    if (this.closed) throw new SigninFailed("Household is stopping: no ChatGPT sign-in starts now");
    const before = this.byKey.get(name);
    if (before?.saving) throw new SigninFailed(`a ChatGPT sign-in of key '${name}' is being saved right now: wait a moment`);
    if (before && !before.cancelled) throw new SigninFailed(`a ChatGPT sign-in of key '${name}' is already under way: finish or cancel it first`);
    const attempt: LoginAttempt = {
      id: randomUUID(), cancelled: false, saving: false, removed: false, controller: new AbortController(),
      cancel: () => {
        if (attempt.saving) return false;
        if (attempt.cancelled) return true;
        attempt.cancelled = true;
        attempt.controller.abort();
        if (attempt.vm) void attempt.vm.close().catch(() => {});
        return true;
      },
    };
    this.byKey.set(name, attempt);
    return attempt;
  }

  /** Whether `attempt` is still key `name`'s, not ended, its name not removed, and Household is not stopping. */
  current(name: string, attempt: LoginAttempt): boolean { return !this.closed && !attempt.cancelled && !attempt.removed && this.byKey.get(name) === attempt; }

  end(name: string, attempt: LoginAttempt): void { if (this.byKey.get(name) === attempt) this.byKey.delete(name); }

  /**
   * Key `name` is removed: its attempt is marked so (never to publish its key: its save's edit asks under the config's
   * lock), and ends unless it is saving. Apart from a cancel, which a save in progress refuses.
   */
  invalidate(name: string): void {
    const attempt = this.byKey.get(name);
    if (!attempt) return;
    attempt.removed = true;
    attempt.cancel();
  }

  /** Household is stopping: no attempt starts any more, and each not saving ends. */
  close(): void {
    this.closed = true;
    for (const attempt of this.byKey.values()) attempt.cancel();
  }

  /** Runs save `job`, counted until it settles. */
  async saving<T>(job: () => Promise<T>): Promise<T> {
    const run = job();
    const settled = run.then(() => {}, () => {});
    this.saves.add(settled);
    void settled.then(() => this.saves.delete(settled));
    return run;
  }

  /** Whether a save is under way. */
  busy(): boolean { return this.saves.size > 0; }

  /** Every save under way has settled. */
  async idle(): Promise<void> { while (this.saves.size) await Promise.all([...this.saves]); }
}

/** What a device sign-in is made with (`startDeviceLogin`). */
export interface DeviceLoginContext {
  keys: CredentialKeys;
  attempts: DeviceAttempts;
  /** Boots a sign-in VM; `signal` gives up one still waiting or booting; `progress` hears its phases. */
  launch(signal: AbortSignal, progress?: (phase: SigninPhase) => void): Promise<SigninVm>;
  /** Key `name`'s store, read, written by core's checked rules; `removeStore` removes that file alone (siblings stay). */
  readStore(name: string): Promise<string | undefined>;
  writeStore(name: string, text: string): Promise<void>;
  removeStore(name: string): Promise<void>;
  lock: StoreLock;
  removing?(name: string): string | undefined;
  /** A sign-in was saved under key `name` (its renewals start afresh). */
  saved?(name: string): void;
  /** Fixed words for the owner's log (a store that could not be put back). */
  log?(text: string): void;
  /** How the VM's login is waited for (tests). */
  login?: Parameters<typeof vmDeviceLogin>[2];
}

/**
 * Subscription `name` signed in, in the daemon (the one process that touches the stores): Codex's own device sign-in in
 * a throwaway VM of the Codex image (vm-login.ts), its pinned link and code handed back for the web or the terminal to
 * show. Resolves once both are known; `done` says how the sign-in ended (after 15 minutes Codex gives up by itself).
 * The attempt is registered before anything is awaited (H6), and promoted into the key's store, holding the store's
 * lock, only while it is still the key's: a replacement, a cancel, a confirmed removal of the key or the stop ends it
 * first, and a deletion that comes once saving has begun is ordered after the save by that same lock. What the owner
 * reads of a failure is fixed words only (`SigninFailed`).
 */
export async function startDeviceLogin(name: string, note: string | undefined, context: DeviceLoginContext, options: { progress?(phase: SigninPhase): void; signal?: AbortSignal } = {}): Promise<DeviceLogin> {
  assertName("key", name); // before a name can become a directory
  const { attempts, keys } = context;
  const attempt = attempts.begin(name);
  // A removed key of that name still being deleted: refused now, and again as it is saved (p6-design.md §4.11).
  const refuse = () => { const words = context.removing?.(name); if (words) throw new SigninFailed(words); };
  const check = () => { if (!attempts.current(name, attempt)) throw replaced(); };
  options.signal?.addEventListener("abort", () => attempt.cancel(), { once: true });
  if (options.signal?.aborted) attempt.cancel();
  const signal = attempt.controller.signal;
  let started: Awaited<ReturnType<typeof vmDeviceLogin>>;
  try {
    refuse();
    await subscriptionKey(keys, name);
    check();
    // Its VM, raced against the attempt's end (a cancel during the image or the boot ends the start at once): one that
    // comes after is closed when it does.
    const launched = context.launch(signal, options.progress);
    const ended = new Promise<undefined>((resolve) => { if (signal.aborted) resolve(undefined); else signal.addEventListener("abort", () => resolve(undefined), { once: true }); });
    const vm = await Promise.race([launched, ended]);
    if (!vm) { void launched.then((late) => late.close()).catch(() => {}); throw replaced(); }
    attempt.vm = vm;
    if (!attempts.current(name, attempt)) { void vm.close().catch(() => {}); throw replaced(); }
    options.progress?.("login");
    started = await vmDeviceLogin(vm, signal, context.login);
    check();
  } catch (error) {
    attempts.end(name, attempt);
    if (attempt.vm) void attempt.vm.close().catch(() => {});
    throw attempt.cancelled ? replaced() : error instanceof HouseholdError ? error : new SigninFailed("the ChatGPT sign-in could not start; no key was saved. Start again.");
  }
  const vm = attempt.vm!;
  const done = (async () => {
    try {
      const text = await started.finished;
      // Its VM is done once Codex has saved: it goes now, not after the save.
      void vm.close().catch(() => {});
      check();
      if (text === undefined) throw new SigninFailed(NOT_FINISHED);
      let store: ReturnType<typeof parseChatgptStore>;
      try {
        store = parseChatgptStore(text);
        if (!publishable(store, Date.now())) throw new Error("not usable");
      } catch { throw new SigninFailed("Codex signed in, but what it saved is no ChatGPT sign-in Household can use; no key was saved. Start again."); }
      // Promoted holding the store, as one step: still the attempt of the key (checked again under the lock), the key's
      // name not being removed, add or update decided from household.yaml as it is now, the file written, then the key.
      // Counted as a save under way from there (the stop waits for it, H3).
      await context.lock(name, () => attempts.saving(async () => {
        check();
        attempt.saving = true;
        refuse();
        const existing = await subscriptionKey(keys, name);
        // What a sign-in replaces, kept until its key is saved: a definite refusal puts it back (H7: P6.8). One that can't
        // be read is never overwritten.
        let previous: string | undefined;
        try { previous = await context.readStore(name); } catch { throw new SigninFailed(`key '${name}'s current ChatGPT sign-in could not be read, so it was left as it is; no key was saved`); }
        await context.writeStore(name, text);
        try { await saveSubscription(keys, name, store.accountId, note ?? "Household ChatGPT subscription", existing, () => !attempt.removed); }
        catch (error) {
          // Definitely refused, nothing published: this attempt's file goes back to what was there (or goes, alone).
          // Uncertain or committed: the new file stays (it may be the key's now).
          if (error instanceof KeyEditRefused || error instanceof KeyKindChanged) {
            try {
              if (previous !== undefined) await context.writeStore(name, previous);
              else await context.removeStore(name);
            } catch {
              context.log?.(`ChatGPT sign-in '${name}': the sign-in it replaced could not be put back after the config refused the new one`);
              throw new SigninFailed(`the config refused key '${name}' as it was, and the sign-in it replaced could not be put back: sign in again`);
            }
            // Refused because its name was removed meanwhile: said as an ended sign-in.
            if (attempt.removed) throw replaced();
          }
          throw error;
        }
        context.saved?.(name);
      }));
    } catch (error) {
      throw safely(error, NOT_FINISHED);
    } finally {
      attempts.end(name, attempt);
      void vm.close().catch(() => {});
    }
  })();
  done.catch(() => undefined);
  return { ...started.prompt, done, cancel: () => attempt.cancel() };
}

/** Whether `content` is a ChatGPT auth store of account `accountId`, with the tokens that renew it. */
export function storeOfAccount(content: string, accountId: string): boolean {
  try {
    const auth = JSON.parse(content);
    // Expired access tokens remain portable: the dedicated refresh token renews them after restore.
    return auth.auth_mode === "chatgpt" && auth.tokens?.account_id === accountId && typeof auth.tokens?.access_token === "string" && !!auth.tokens.access_token && typeof auth.tokens?.refresh_token === "string" && !!auth.tokens.refresh_token.trim();
  } catch {
    return false;
  }
}

/**
 * Whose a ChatGPT sign-in is (its id token's email and plan) and when its token runs out, for the key list: read by
 * core's checked rules (`read`, bounded, strict), and only when it is the account the key's marker names (`value`; a
 * stale marker never shows another account's details). Undefined when unreadable or not that account's.
 */
export function codexSigninInfo(read: ((name: string) => string | undefined) | undefined, name: string, value?: string): SigninInfo | undefined {
  try {
    assertName("key", name);
    const text = read?.(name);
    if (text === undefined) return undefined;
    const store = parseChatgptStore(text);
    const account = value === undefined ? undefined : parseSubscriptionMarker(value);
    if (value !== undefined && store.accountId !== account) return undefined;
    // Renewed when the store on disk says Codex last refreshed it: a rotation's store is saved only once it is checked
    // (that account's, usable), so this moves with each saved renewal, as a sign-in's own save sets it first.
    return {
      ...(store.email ? { email: store.email } : {}), ...(store.plan ? { subscriptionType: store.plan } : {}), expiresAt: store.expiresAt,
      ...(store.lastRefreshAt !== undefined ? { renewedAt: store.lastRefreshAt } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The keepers of the subscriptions, each generation's reading `read` and renewing through `renewals`. */
export function codexKeeper(read: (name: string) => Promise<string | undefined>, renewals: CodexRenewals): Keeper {
  return (options) => startCodexRefresh({ ...options, keys: options.keys.map(({ name, value }) => ({ name, value })) }, { read, renewals });
}

/**
 * Subscription `name`'s store goes with its key (its refresh token too), holding its store: after any renewal's write,
 * never between a sign-in's promotion of its file and its key. Core's checked removal (no link followed).
 */
async function forgetSubscription(root: string, name: string, renewals: CodexRenewals, remove?: (key: string) => Promise<void>): Promise<void> {
  assertName("key", name); // before a name can become a path
  await renewals.lock(name, async () => {
    await (remove ? remove(name) : rm(join(root, name), { recursive: true, force: true }));
    // Its queued work and backoff go with it (a new sign-in of that name starts afresh).
    renewals.forget(name);
  });
}


/** Household's ChatGPT subscriptions, as their harness declares them. */
export const codexSubscription: CredentialSource = {
  id: "codex-chatgpt",
  // Its harness, as a literal: its keepers are found by it, and only it may use this source until P6.2. Its renewals and
  // device sign-ins boot that harness's locked image (`utility`), whatever the Codex plugin's state.
  harness: "codex-app-server",
  marker: SUBSCRIPTION_MARKER,
  provider: "openai",
  service: "ChatGPT",
  folder: "codex-auth",
  vmHosts: CODEX_SIGNIN_HOSTS,
  // Codex's account/read looks its workspace up on chatgpt.com after the exchange; refused, it only says it failed.
  vmExpectedMisses: [{ host: "chatgpt.com", port: 443 }],
  // Its renewals boot the Codex harness's locked image, whatever the Codex plugin's state (p6-design.md D21).
  utility: { image: "codex-app-server", home: "/home/agent", env: {} },
  connect: "device",
  about: ["It's Household's own ChatGPT sign-in: the Codex on this computer stays as it is. It is stored with Household and included in its backups."],
  setup: {
    keyName: "chatgpt", recommended: true, connectors: "ChatGPT apps",
    description: "Plus or Pro, with a code on any device. Your bots can also get this account's ChatGPT apps.",
    help: "https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices",
  },
  backup: { kind: "files", label: "Codex subscription", version: 1, paths: ["{key}/auth.json"], legacy: true, accept: (_path, content, key) => key !== undefined && storeOfAccount(content, key.account) },
  start: (deps) => startCodexSubscriptions(deps),
};

/** The renewals of a source started with `deps`: its stores read and written by core's checked rules, in its VMs. */
export function codexRenewals(deps: CredentialSourceDeps, log?: (text: string) => void): CodexRenewals {
  const none = () => Promise.reject(new HouseholdError("this Household reads no ChatGPT sign-ins here"));
  return new CodexRenewals({
    readStore: (name) => (deps.readKeyFile ? deps.readKeyFile(name, "auth.json", STORE_MAX_BYTES) : none()),
    writeStore: (name, text) => (deps.writeKeyFile ? deps.writeKeyFile(name, "auth.json", text) : none()),
    launch: (signal) => (deps.launch ? deps.launch("renew", undefined, signal) : Promise.reject(new HouseholdError("this Household boots no sign-in VMs here"))),
    exchange: (vm, input, guard, accept) => vmExchange(vm, input, guard, { accept }),
    cleanup: (vm) => vmCleanup(vm),
    ...(deps.now ? { now: deps.now } : {}),
    ...(log ? { log } : {}),
  });
}

/**
 * The subscriptions started: one renewal worker of their stores (one renewal at a time, its outcomes and backoffs
 * outliving every keeper), each reload's keeper reading and publishing, the device sign-ins in VMs of their own.
 */
export function startCodexSubscriptions(deps: CredentialSourceDeps, renewals: CodexRenewals = codexRenewals(deps, deps.log)): LiveCredentialSource {
  /** Each key's device sign-in attempt under way (one at a time), all ended at the stop's signal. */
  const attempts = new DeviceAttempts();
  const lock: StoreLock = (name, job) => renewals.lock(name, job);
  // What older builds and crashes left beside the stores, swept conservatively by core's checked rules, each key's under
  // its store's lock (infra/legacy-sweep.ts).
  void deps.sweepLegacy?.(LEGACY, {
    lock,
    ...(deps.removing ? { removing: deps.removing } : {}),
    kept: (key) => deps.log?.(`ChatGPT sign-in '${key}': an older renewal left a copy of its sign-in in its folder; Household kept it there`),
  }).catch(() => {});
  const read = (name: string) => (deps.readKeyFile ? deps.readKeyFile(name, "auth.json", STORE_MAX_BYTES) : Promise.resolve(undefined));
  const none = () => Promise.reject(new HouseholdError("this Household keeps no ChatGPT sign-ins here"));
  const context: DeviceLoginContext = {
    keys: deps.keys, attempts, lock,
    launch: (signal, progress) => (deps.launch ? deps.launch("signin", progress, signal) : Promise.reject(new HouseholdError("this Household boots no sign-in VMs here"))),
    readStore: read,
    writeStore: (name, text) => (deps.writeKeyFile ? deps.writeKeyFile(name, "auth.json", text) : none()),
    // This attempt's file alone: its key folder and whatever else is in it (an older copy kept by the sweep) stay.
    removeStore: (name) => (deps.removeKeyFile ? deps.removeKeyFile(name, "auth.json") : none()),
    saved: (key) => renewals.clearFailure(key),
    ...(deps.removing ? { removing: deps.removing } : {}),
    ...(deps.log ? { log: deps.log } : {}),
  };
  return {
    refresh: codexKeeper(read, renewals),
    info: (key, value) => codexSigninInfo(deps.readKeyFileSync ? (name) => deps.readKeyFileSync!(name, "auth.json", STORE_MAX_BYTES) : undefined, key, value),
    forget: (key) => forgetSubscription(deps.root, key, renewals, deps.removeKey),
    hold: (key) => {
      assertName("key", key);
      const held = renewals.hold(key);
      // A confirmed removal ends the key's sign-in under way too (one already saving finishes; the deletion comes after).
      return { abort: () => { held.abort(); attempts.invalidate(key); }, release: () => held.release() };
    },
    // A stop waits for renewals and for sign-ins being saved alike (bounded by its deadline).
    idle: async () => { await Promise.all([renewals.idle(), attempts.idle()]); },
    exchanging: () => renewals.exchanging() || attempts.busy(),
    writing: () => renewals.writing() || attempts.busy(),
    closeSignins: () => attempts.close(),
    endSignins: (key) => attempts.invalidate(key),
    mint: { kind: "device", flow: { start: (name, note, options) => startDeviceLogin(name, note, context, options) } },
  };
}
