import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { codexAuthEnvironment, readLocalCodexAuth, type LocalCodexAuth } from "./host-auth";
import { hostCodex } from "./host-codex";
import { parseChatgptStore, parseSubscriptionMarker, STORE_MAX_BYTES, SUBSCRIPTION_MARKER, SUBSCRIPTION_PREFIX } from "./auth";
import { CodexRenewals, startCodexRefresh } from "./renewals";
import { vmCleanup, vmExchange } from "./vm-renew";
import { KeyKindChanged, type CredentialKeys, type CredentialSource, type CredentialSourceDeps, type DeviceLogin, type Keeper, type LiveCredentialSource, type SigninInfo } from "../../core/credential-source";
import { HouseholdError } from "../../core/errors";
import { assertName } from "../../core/names";

/** Where each sign-in attempt writes, beside the stores: nothing of it is a key's until it is promoted. */
const ATTEMPT_PREFIX = ".signin-";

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

/** Each of the auth store's folders must be a plain one: never a link to an unrelated CLI's auth. */
function assertAuthDestination(root: string, name: string): void {
  for (const path of [root, join(root, name)]) {
    const present = lstatSync(path, { throwIfNoEntry: false });
    if (present && !present.isDirectory()) throw new HouseholdError(`Codex subscription ${name}: dedicated auth directory must be a plain folder`);
  }
}

/** The key named `name` now, refused when it is another kind than a ChatGPT sign-in (never quietly replaced). */
async function subscriptionKey(keys: CredentialKeys, name: string) {
  const existing = await keys.find(name);
  if (existing && (existing.provider !== "openai" || !parseSubscriptionMarker(existing.value))) {
    throw new HouseholdError(`key '${name}' already exists: choose another name for the subscription`);
  }
  return existing;
}

/** Subscription `name`'s store, made private: its folder and its auth.json (one there must be a plain file). */
function dedicatedHome(root: string, name: string) {
  assertAuthDestination(root, name);
  const home = join(root, name);
  const file = join(home, "auth.json");
  const present = lstatSync(file, { throwIfNoEntry: false });
  if (present && !present.isFile()) throw new HouseholdError("dedicated Codex auth.json must be a plain file");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  return { home, file };
}


/** A sign-in attempt of a key: replaced (cancelled) by a newer one until it starts saving, then it is the one saved. */
export interface LoginAttempt { cancelled: boolean; saving: boolean }

async function saveSubscription(keys: CredentialKeys, name: string, file: string, auth: LocalCodexAuth, note: string, existing?: { note?: string }) {
  chmodSync(file, 0o600);
  const fields = { provider: "openai", value: `${SUBSCRIPTION_PREFIX}${auth.accountId}`, note: existing?.note ?? note };
  // Never over another kind of key put under its name meanwhile (asked again under the config's lock).
  if (existing) await keys.update(name, fields, (current) => current.provider === "openai" && parseSubscriptionMarker(current.value) !== undefined);
  else await keys.add(name, fields);
}

// Terminal colour codes, which start with the ESC control character.
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/** Where Codex's device sign-in says to go, and its one-time code, from what it printed so far. */
export function deviceLoginPrompt(output: string): { url: string; code: string } | undefined {
  const text = output.replace(ANSI, "");
  // The device page's address, not any other link Codex might print first.
  const urls = text.match(/https:\/\/\S+/g) ?? [];
  const url = urls.find((each) => each.includes("device")) ?? urls[0];
  const code = /\b[A-Z0-9]{4,}-[A-Z0-9]{4,}\b/.exec(text)?.[0];
  return url && code ? { url, code } : undefined;
}


/**
 * Subscription `name` signed in, in the daemon (the one process that touches the stores): Household's own Codex starts
 * a device sign-in into Household's own auth store for it, independently of any host Codex installation, and what it
 * prints (a link and a code) is handed back for the web or the terminal to show. Resolves once both are known; `done`
 * says how the sign-in ended (after 15 minutes Codex gives up by itself). Each attempt writes into a folder of its own,
 * promoted into the key's store only if it is still the key's attempt when it is saved.
 */
export async function startDeviceLogin(root: string, keys: CredentialKeys, name: string, note?: string, store: { lock?: StoreLock; saved?: (name: string) => void; removing?: (name: string) => string | undefined; attempts?: Map<string, LoginAttempt> } = {}): Promise<DeviceLogin> {
  assertName("key", name); // before a name can become a directory
  // A removed key of that name still being deleted: refused now, and again as it is saved (p6-design.md §4.11).
  const refuse = () => { const words = store.removing?.(name); if (words) throw new HouseholdError(words); };
  refuse();
  await subscriptionKey(keys, name);
  assertAuthDestination(root, name);
  // One attempt of a key at a time: a newer one replaces one that has not started saving (its output never promoted).
  const attempts = store.attempts ?? new Map<string, LoginAttempt>();
  const before = attempts.get(name);
  if (before && !before.cancelled) throw new HouseholdError(`a ChatGPT sign-in of key '${name}' is already under way: finish or cancel it first`);
  const attempt: LoginAttempt = { cancelled: false, saving: false };
  attempts.set(name, attempt);
  // From here every way out lets go of this attempt (and only it) and of the folder it made.
  let made: string | undefined;
  const over = async () => {
    if (attempts.get(name) === attempt) attempts.delete(name);
    if (made !== undefined) await rm(made, { recursive: true, force: true }).catch(() => {});
  };
  let scratch: string;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    // Its own folder: what Codex writes stays out of the key's store until this attempt is the one saved.
    scratch = await mkdtemp(join(root, ATTEMPT_PREFIX));
    made = scratch;
    chmodSync(scratch, 0o700);
  } catch (error) {
    await over();
    throw error;
  }
  let child: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    child = Bun.spawn([hostCodex(), "-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"', "login", "--device-auth"], {
      cwd: scratch, env: codexAuthEnvironment(scratch), stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
  } catch {
    await over();
    throw new HouseholdError("could not start Household's Codex: reinstall Household, then try again");
  }
  let output = "";
  const read = async (stream: ReadableStream<Uint8Array>, found: () => void) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      output += decoder.decode(chunk, { stream: true });
      if (deviceLoginPrompt(output)) found();
    }
  };
  let prompt: { url: string; code: string };
  try {
    prompt = await new Promise<{ url: string; code: string }>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => { if (settled) return; settled = true; child.kill("SIGTERM"); reject(new HouseholdError("Codex did not start a sign-in in 30 seconds")); }, 30_000);
      const found = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(deviceLoginPrompt(output)!); };
      void Promise.all([read(child.stdout, found), read(child.stderr, found)]).then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const last = output.replace(ANSI, "").trim().split("\n").at(-1);
        reject(new HouseholdError(`Codex did not start a sign-in${last ? `: ${last}` : ""}`));
      });
    });
  } catch (error) {
    await over();
    throw error;
  }
  const replaced = () => new HouseholdError("this ChatGPT sign-in was replaced or cancelled; no key was saved");
  const done = (async () => {
    try {
      if (await child.exited !== 0) throw new HouseholdError("the ChatGPT sign-in did not finish; no key was saved");
      if (attempt.cancelled) throw replaced();
      const auth = await readLocalCodexAuth(undefined, { home: scratch });
      // Promoted holding the store, as one step: still the attempt of the key, the key's name not being removed, add
      // or update decided from household.yaml as it is now, the file moved in, then the key saved (p6-design.md §4.11).
      const locked: StoreLock = store.lock ?? ((_name, job) => job());
      await locked(name, async () => {
        if (attempt.cancelled || attempts.get(name) !== attempt) throw replaced();
        attempt.saving = true;
        refuse();
        const existing = await subscriptionKey(keys, name);
        const { file } = dedicatedHome(root, name);
        await rename(join(scratch, "auth.json"), file);
        try { await saveSubscription(keys, name, file, auth, note ?? "Household ChatGPT subscription", existing); }
        catch (error) { if (!existing || error instanceof KeyKindChanged) await rm(file, { force: true }).catch(() => {}); throw error; }
        store.saved?.(name);
      });
    } finally { await over(); }
  })();
  done.catch(() => undefined);
  return { ...prompt, done, cancel: () => { if (!attempt.saving) attempt.cancelled = true; child.kill("SIGTERM"); } };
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
    return { ...(store.email ? { email: store.email } : {}), ...(store.plan ? { subscriptionType: store.plan } : {}), expiresAt: store.expiresAt };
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
  // Its harness, as a literal: its keepers are found by it, and only it may use this source until P6.2. Its renewals
  // boot that harness's locked image (`utility`), whatever the Codex plugin's state; its device sign-ins still run on
  // the host's Codex until P6.4b.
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
 * outliving every keeper), each reload's keeper reading and publishing, the device sign-ins on the host.
 */
export function startCodexSubscriptions(deps: CredentialSourceDeps, renewals: CodexRenewals = codexRenewals(deps, deps.log)): LiveCredentialSource {
  /** Each key's sign-in attempt under way (one at a time). */
  const attempts = new Map<string, LoginAttempt>();
  const lock: StoreLock = (name, job) => renewals.lock(name, job);
  // What older builds and crashes left beside the stores, swept conservatively by core's checked rules, each key's under
  // its store's lock (infra/legacy-sweep.ts).
  void deps.sweepLegacy?.(LEGACY, {
    lock,
    ...(deps.removing ? { removing: deps.removing } : {}),
    kept: (key) => deps.log?.(`ChatGPT sign-in '${key}': an older renewal left a copy of its sign-in in its folder; Household kept it there`),
  }).catch(() => {});
  const read = (name: string) => (deps.readKeyFile ? deps.readKeyFile(name, "auth.json", STORE_MAX_BYTES) : Promise.resolve(undefined));
  return {
    refresh: codexKeeper(read, renewals),
    info: (key, value) => codexSigninInfo(deps.readKeyFileSync ? (name) => deps.readKeyFileSync!(name, "auth.json", STORE_MAX_BYTES) : undefined, key, value),
    forget: (key) => forgetSubscription(deps.root, key, renewals, deps.removeKey),
    hold: (key) => { assertName("key", key); return renewals.hold(key); },
    idle: () => renewals.idle(),
    exchanging: () => renewals.exchanging(),
    writing: () => renewals.writing(),
    mint: { kind: "device", flow: {
      start: (name, note) => startDeviceLogin(deps.root, deps.keys, name, note, { attempts, lock, saved: (key) => renewals.clearFailure(key), ...(deps.removing ? { removing: deps.removing } : {}) }),
    } },
  };
}
