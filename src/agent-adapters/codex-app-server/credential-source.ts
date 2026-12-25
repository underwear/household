import { chmodSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { codexAuthEnvironment, CodexRefresher, readLocalCodexAuth, startCodexRefresh, type LocalCodexAuth, type RefreshFailures, type RefreshReservations } from "./host-auth";
import { hostCodex } from "./host-codex";
import { parseSubscriptionMarker, SUBSCRIPTION_MARKER, SUBSCRIPTION_PREFIX } from "./auth";
import { codexAppServer } from ".";
import type { CredentialKeys, CredentialSource, CredentialSourceDeps, DeviceLogin, Keeper, LiveCredentialSource, SigninInfo } from "../../core/credential-source";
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

/** Household's own auth store for subscription `name`, made private; its auth.json, and whether one is there. */
async function dedicatedHome(root: string, keys: CredentialKeys, name: string) {
  assertName("key", name); // before a name can become a directory
  const existing = await keys.find(name);
  if (existing && (existing.provider !== "openai" || !parseSubscriptionMarker(existing.value))) {
    throw new HouseholdError(`key '${name}' already exists: choose another name for the subscription`);
  }
  assertAuthDestination(root, name);
  const home = join(root, name);
  const file = join(home, "auth.json");
  const present = lstatSync(file, { throwIfNoEntry: false });
  if (present && !present.isFile()) throw new HouseholdError("dedicated Codex auth.json must be a plain file");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  return { existing, home, file, present: Boolean(present) };
}

/** The login in `home`, refreshed by Household's Codex when it has expired; undefined when it cannot be. */
async function usableLogin(home: string, refresher: LoginRefresher): Promise<LocalCodexAuth | undefined> {
  try { return await readLocalCodexAuth(undefined, { home }); } catch {
    try {
      await refresher.refresh(home);
      return await readLocalCodexAuth(undefined, { home });
    } catch { return undefined; }
  }
}

async function saveSubscription(keys: CredentialKeys, name: string, file: string, auth: LocalCodexAuth, note: string, existing?: { note?: string }) {
  chmodSync(file, 0o600);
  const fields = { provider: "openai", value: `${SUBSCRIPTION_PREFIX}${auth.accountId}`, note: existing?.note ?? note };
  if (existing) await keys.update(name, fields);
  else await keys.add(name, fields);
}

/**
 * A subscription belongs to Household's config, independently of any host Codex installation: Household's own Codex
 * signs in (a device code, so from any browser, a phone too) into its own auth store. `say` shows a line to the person
 * at the terminal; Codex's own sign-in prompts go to the terminal directly. `refresher` renews an expired login kept
 * from before: the process's one (its source's, started once). Another process's refresher is not seen: the CLI runs
 * this only with no daemon running, and keeps one from starting meanwhile (`keySignin`, cli/signin.ts).
 */
export async function connectCodex(root: string, keys: CredentialKeys, name: string, say: (line: string) => void, refresher: LoginRefresher, note?: string): Promise<void> {
  const { existing, home, file, present } = await dedicatedHome(root, keys, name);
  let auth = present ? await usableLogin(home, refresher) : undefined; // a failed or expired login is replaced by a new one
  if (!auth) {
    say(`Sign in to ChatGPT for Household subscription '${name}'; this login is stored with Household and included in its backups.`);
    let child;
    try {
      child = Bun.spawn([hostCodex(), "-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"', "login", "--device-auth"], {
        cwd: home, env: codexAuthEnvironment(home), stdin: "inherit", stdout: "inherit", stderr: "inherit",
      });
    } catch {
      throw new HouseholdError("could not start Household's Codex: run `bun run setup` in the Household checkout, then try again");
    }
    const halt = () => child.kill("SIGTERM");
    process.once("SIGINT", halt);
    process.once("SIGTERM", halt);
    try {
      if (await child.exited !== 0) throw new HouseholdError("Codex subscription login did not finish; no key was saved");
    } finally {
      process.off("SIGINT", halt);
      process.off("SIGTERM", halt);
    }
    auth = await readLocalCodexAuth(undefined, { home });
  }
  await saveSubscription(keys, name, file, auth, note ?? "Household ChatGPT subscription", existing);
  say(`subscription '${name}' connected; dedicated credentials stay with Household`);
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
 * Subscription `name` signed in as `connectCodex` does, for a browser: Household's own Codex starts a device
 * sign-in, and what it prints (a link and a code) is handed back instead of shown in a terminal. Resolves once both
 * are known; `done` says how the sign-in ended (after 15 minutes Codex gives up by itself).
 */
export async function startDeviceLogin(root: string, keys: CredentialKeys, name: string, note?: string): Promise<DeviceLogin> {
  const { existing, home, file } = await dedicatedHome(root, keys, name);
  let child: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    child = Bun.spawn([hostCodex(), "-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"', "login", "--device-auth"], {
      cwd: home, env: codexAuthEnvironment(home), stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
  } catch {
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
  const prompt = await new Promise<{ url: string; code: string }>((resolve, reject) => {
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
  const done = (async () => {
    if (await child.exited !== 0) throw new HouseholdError("the ChatGPT sign-in did not finish; no key was saved");
    const auth = await readLocalCodexAuth(undefined, { home });
    await saveSubscription(keys, name, file, auth, note ?? "Household ChatGPT subscription", existing);
  })();
  done.catch(() => undefined);
  return { ...prompt, done, cancel: () => child.kill("SIGTERM") };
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
export function codexKeeper(root: string, refresher: LoginRefresher): Keeper {
  return (options) => startCodexRefresh(
    { ...options, keys: options.keys.map((key) => ({ ...key, home: join(root, key.name) })) },
    { refresh: (home) => refresher.refresh(home), ...(refresher.failures ? { failures: refresher.failures } : {}), ...(refresher.reservations ? { reservations: refresher.reservations } : {}) },
  );
}

/**
 * Subscription `name`'s store goes with its key (its refresh token too), once any renewal of it has its outcome: a
 * link in its place goes, never what it points to.
 */
async function forgetSubscription(root: string, name: string, refresher: LoginRefresher): Promise<void> {
  assertName("key", name); // before a name can become a path
  const home = join(root, name);
  for (let held = refresher.reservations?.get(home); held; held = refresher.reservations?.get(home)) await held.catch(() => {});
  await rm(home, { recursive: true, force: true });
}

/** Household's ChatGPT subscriptions, as their harness declares them. */
export const codexSubscription: CredentialSource = {
  id: "codex-chatgpt",
  harness: codexAppServer.name,
  marker: SUBSCRIPTION_MARKER,
  provider: "openai",
  service: "ChatGPT",
  folder: "codex-auth",
  connect: "device",
  about: ["It's Household's own ChatGPT sign-in: the Codex on this computer stays as it is. It is stored with Household and included in its backups."],
  backup: { kind: "files", label: "Codex subscription", version: 1, paths: ["{key}/auth.json"], legacy: true, accept: (_path, content, key) => key !== undefined && storeOfAccount(content, key.account) },
  start: (deps) => startCodexSubscriptions(deps, new CodexRefresher()),
};

/**
 * The subscriptions started, on `refresher`: the process's one refresher of their stores, so two refreshes of a store
 * never overlap (each rotates its refresh token). Another process's refreshes are not seen.
 */
export function startCodexSubscriptions(deps: CredentialSourceDeps, refresher: LoginRefresher): LiveCredentialSource {
  return {
    refresh: codexKeeper(deps.root, refresher),
    info: (key) => codexSigninInfo(deps.root, key),
    forget: (key) => forgetSubscription(deps.root, key, refresher),
    mint: { kind: "device", flow: {
      start: (name, note) => startDeviceLogin(deps.root, deps.keys, name, note),
      inTerminal: (name, say, note) => connectCodex(deps.root, deps.keys, name, say, refresher, note),
    } },
  };
}
