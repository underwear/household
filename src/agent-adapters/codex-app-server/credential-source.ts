import { chmodSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { codexAuthEnvironment, CodexRefresher, readLocalCodexAuth, startCodexRefresh, type LocalCodexAuth, type RefreshFailures, type RefreshReservations } from "./host-auth";
import { hostCodex } from "./host-codex";
import { parseSubscriptionMarker, SUBSCRIPTION_MARKER, SUBSCRIPTION_PREFIX } from "./auth";
import { KeyKindChanged, type CredentialKeys, type CredentialSource, type CredentialSourceDeps, type DeviceLogin, type Keeper, type LiveCredentialSource, type SigninInfo } from "../../core/credential-source";
import { HouseholdError } from "../../core/errors";
import { assertName } from "../../core/names";

/*
 * Household's ChatGPT subscriptions (`codex-chatgpt:` keys): Household's own Codex signs in (a device code) into an
 * auth store of Household's, one per key beside the config, and renews it on the host; the gateway gets its current
 * token. The stores go into backups: their refresh tokens renew them after a restore.
 */

/** What renews the login files Household keeps on the host. */
export interface LoginRefresher {
  refresh(home: string): Promise<void>;
  /** Its stores' failed refreshes in a row, shared by every keeper on it (`CodexRefresher.failures`). */
  readonly failures?: RefreshFailures;
  /** Its stores' renewals under way, shared too (`CodexRefresher.reservations`). */
  readonly reservations?: RefreshReservations;
}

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

/** Where each sign-in attempt writes, beside the stores: nothing of it is a key's until it is promoted. */
const ATTEMPT_PREFIX = ".signin-";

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
 * Runs `job` holding store `home` as the refreshes do (`reservations`: one job of a store at a time, a renewal, a
 * removal's deletion, a sign-in's promotion), once every one before it has ended.
 */
async function withStore<T>(reservations: RefreshReservations | undefined, home: string, job: () => Promise<T>): Promise<T> {
  if (!reservations) return job();
  for (let held = reservations.get(home); held; held = reservations.get(home)) await held.catch(() => {});
  let release!: () => void;
  reservations.set(home, new Promise<void>((done) => { release = done; }));
  try { return await job(); } finally {
    reservations.delete(home);
    release();
  }
}

/**
 * Subscription `name` signed in, in the daemon (the one process that touches the stores): Household's own Codex starts
 * a device sign-in into Household's own auth store for it, independently of any host Codex installation, and what it
 * prints (a link and a code) is handed back for the web or the terminal to show. Resolves once both are known; `done`
 * says how the sign-in ended (after 15 minutes Codex gives up by itself). Each attempt writes into a folder of its own,
 * promoted into the key's store only if it is still the key's attempt when it is saved.
 */
export async function startDeviceLogin(root: string, keys: CredentialKeys, name: string, note?: string, store: { reservations?: RefreshReservations; removing?: (name: string) => string | undefined; attempts?: Map<string, LoginAttempt> } = {}): Promise<DeviceLogin> {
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
      await withStore(store.reservations, join(root, name), async () => {
        if (attempt.cancelled || attempts.get(name) !== attempt) throw replaced();
        attempt.saving = true;
        refuse();
        const existing = await subscriptionKey(keys, name);
        const { file } = dedicatedHome(root, name);
        await rename(join(scratch, "auth.json"), file);
        try { await saveSubscription(keys, name, file, auth, note ?? "Household ChatGPT subscription", existing); }
        catch (error) { if (!existing || error instanceof KeyKindChanged) await rm(file, { force: true }).catch(() => {}); throw error; }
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

/** Whose a ChatGPT sign-in is (its id token's email and plan) and when its token runs out, for the key list; undefined when unreadable. */
export function codexSigninInfo(root: string, name: string): SigninInfo | undefined {
  try {
    const auth = JSON.parse(readFileSync(join(root, name, "auth.json"), "utf8"));
    const claims = (token: unknown) => JSON.parse(Buffer.from(String(token).split(".")[1] ?? "", "base64url").toString("utf8"));
    const id = claims(auth.tokens?.id_token);
    const access = claims(auth.tokens?.access_token);
    const plan = id["https://api.openai.com/auth"]?.chatgpt_plan_type;
    return { ...(typeof id.email === "string" ? { email: id.email } : {}), ...(typeof plan === "string" ? { subscriptionType: plan } : {}), expiresAt: Number(access.exp) * 1000 };
  } catch {
    return undefined;
  }
}

/** The keeper of the subscriptions whose stores are in `root` (one folder per key), all of them on `refresher`. */
export function codexKeeper(root: string, refresher: LoginRefresher, held: { has(home: string): boolean } = { has: () => false }): Keeper {
  return (options) => startCodexRefresh(
    { ...options, keys: options.keys.map((key) => ({ ...key, home: join(root, key.name) })) },
    // A store a removal's deletion holds is never looked at (its refresh token never exchanged again, no failure said).
    { refresh: (home) => refresher.refresh(home), held: (home) => held.has(home), ...(refresher.failures ? { failures: refresher.failures } : {}), ...(refresher.reservations ? { reservations: refresher.reservations } : {}) },
  );
}

/**
 * Subscription `name`'s store goes with its key (its refresh token too), once any renewal of it has its outcome: a
 * link in its place goes, never what it points to.
 */
async function forgetSubscription(root: string, name: string, refresher: LoginRefresher, remove?: (key: string) => Promise<void>): Promise<void> {
  assertName("key", name); // before a name can become a path
  const home = join(root, name);
  // Holding the store: after any renewal of it, never between a sign-in's promotion of its file and its key. Core's
  // checked removal when it gives one (no link followed, not even at the root).
  await withStore(refresher.reservations, home, () => (remove ? remove(name) : rm(home, { recursive: true, force: true })));
}

/** The attempts' folders left in `root` (`ATTEMPT_PREFIX`) removed. */
async function clearAttempts(root: string): Promise<void> {
  let names: string[] = [];
  try { names = await readdir(root); } catch { return; }
  for (const each of names) if (each.startsWith(ATTEMPT_PREFIX)) await rm(join(root, each), { recursive: true, force: true }).catch(() => {});
}

/** Household's ChatGPT subscriptions, as their harness declares them. */
export const codexSubscription: CredentialSource = {
  id: "codex-chatgpt",
  // Its harness, as a literal: its keepers are found by it, and only it may use this source until P6.2 (its sign-ins
  // and renewals run on the host's Codex, so no harness image: none of the Codex plugin's state matters to them).
  harness: "codex-app-server",
  marker: SUBSCRIPTION_MARKER,
  provider: "openai",
  service: "ChatGPT",
  folder: "codex-auth",
  connect: "device",
  about: ["It's Household's own ChatGPT sign-in: the Codex on this computer stays as it is. It is stored with Household and included in its backups."],
  setup: {
    keyName: "chatgpt", recommended: true, connectors: "ChatGPT apps",
    description: "Plus or Pro, with a code on any device. Your bots can also get this account's ChatGPT apps.",
    help: "https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices",
  },
  backup: { kind: "files", label: "Codex subscription", version: 1, paths: ["{key}/auth.json"], legacy: true, accept: (_path, content, key) => key !== undefined && storeOfAccount(content, key.account) },
  start: (deps) => startCodexSubscriptions(deps, new CodexRefresher()),
};

/**
 * The subscriptions started, on `refresher`: the process's one refresher of their stores, so two refreshes of a store
 * never overlap (each rotates its refresh token). Another process's refreshes are not seen.
 */
export function startCodexSubscriptions(deps: CredentialSourceDeps, refresher: LoginRefresher): LiveCredentialSource {
  /** The stores whose refreshes a removal's deletion holds, each with how many holds. */
  const holds = new Map<string, number>();
  /** Each key's sign-in attempt under way (one at a time). */
  const attempts = new Map<string, LoginAttempt>();
  // What attempts a stop or a crash left (each its own folder beside the stores) goes: none was promoted.
  void clearAttempts(deps.root);
  const held = { has: (home: string) => (holds.get(home) ?? 0) > 0 };
  return {
    refresh: codexKeeper(deps.root, refresher, held),
    info: (key) => codexSigninInfo(deps.root, key),
    forget: (key) => forgetSubscription(deps.root, key, refresher, deps.removeKey),
    // A refresh is a host process bounded by its own timeout: held, none starts; the one under way is waited for.
    hold: (key) => {
      assertName("key", key);
      const home = join(deps.root, key);
      holds.set(home, (holds.get(home) ?? 0) + 1);
      let released = false;
      return { abort: () => {}, release: () => { if (released) return; released = true; const left = (holds.get(home) ?? 1) - 1; if (left > 0) holds.set(home, left); else holds.delete(home); } };
    },
    mint: { kind: "device", flow: {
      start: (name, note) => startDeviceLogin(deps.root, deps.keys, name, note, { attempts, ...(refresher.reservations ? { reservations: refresher.reservations } : {}), ...(deps.removing ? { removing: deps.removing } : {}) }),
    } },
  };
}
