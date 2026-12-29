/*
 * What Household ships of ChatGPT sign-ins (p68-design.md §5, P6.9): the file a key's folder holds (Codex's own auth
 * store, `auth.json`) and its strict reading, the marker, the device page and code, the commands a renewal runs, what
 * older releases left in the folder, and the words. Pure data and functions, no imports: Household's registry
 * (`LEGACY_GRANTS["codex-chatgpt"].signinSource`, app/plugins.ts) reads them whatever the plugin's state, and the plugin
 * reads and checks what it hands core with the same functions.
 *
 * What Codex does with such a sign-in (measured on codex-cli 0.178.0, P6.4): its access token lasts about 10 days, its
 * id token names the account; a forced refresh (`account/read {refreshToken: true}`) rotates the refresh token. Its
 * device login prints a page to open and a code to enter there, and saves the store once the code is entered.
 */

/** A key's value for a ChatGPT sign-in Household holds: a reference, no credential. */
export const SUBSCRIPTION_PREFIX = "codex-chatgpt:";
/** The account a key names: the ChatGPT account (workspace) id. */
export const ACCOUNT = /^[A-Za-z0-9_-]{1,128}$/;

/** The account a key's value names, when it is one. */
export function parseSubscriptionMarker(value: string): string | undefined {
  if (!value.startsWith(SUBSCRIPTION_PREFIX)) return undefined;
  const account = value.slice(SUBSCRIPTION_PREFIX.length);
  return ACCOUNT.test(account) ? account : undefined;
}

/** The largest ChatGPT auth store read, sent or saved (measured stores are a few KB). */
export const STORE_MAX_BYTES = 64 * 1024;
/** A token this close to its expiry is not handed out any more: published tokens carry this cutoff. */
export const USABLE_MARGIN_MS = 30_000;
const TOKEN_MAX = 16 * 1024;
const PUBLIC_MAX = 320;

/** A ChatGPT auth store as Codex writes it (`auth.json`), checked; its bytes are kept as they are, never rewritten. */
export interface ChatgptStore {
  accountId: string;
  accessToken: string;
  /** When the access token expires (its `exp`), epoch ms; may be past: an expired token's store still renews. */
  expiresAt: number;
  /** When the access token was issued (its `iat`), epoch ms. */
  issuedAt?: number;
  /** auth.json's `last_refresh`, epoch ms. */
  lastRefreshAt?: number;
  email?: string;
  plan?: string;
}

const refused = () => new Error("Codex ChatGPT authentication is unavailable or invalid; sign in to Codex again");

/**
 * Whether JSON `text` has an object with the same key twice (JSON.parse would keep the last one quietly). A small
 * scanner over strings and braces: `text` is valid JSON already when this is asked.
 */
export function hasDuplicateKeys(text: string): boolean {
  const stack: { keys: Set<string>; object: boolean; expectKey: boolean }[] = [];
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (char === "{") { stack.push({ keys: new Set(), object: true, expectKey: true }); continue; }
    if (char === "[") { stack.push({ keys: new Set(), object: false, expectKey: false }); continue; }
    if (char === "}" || char === "]") { stack.pop(); continue; }
    const top = stack.at(-1);
    if (char === ",") { if (top?.object) top.expectKey = true; continue; }
    if (char === "\"") {
      let end = at + 1;
      for (; end < text.length && text[end] !== "\""; end++) if (text[end] === "\\") end++;
      if (top?.object && top.expectKey) {
        const key = JSON.parse(text.slice(at, end + 1)) as string;
        if (top.keys.has(key)) return true;
        top.keys.add(key);
        top.expectKey = false;
      }
      at = end;
    }
  }
  return false;
}

const isFields = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const boundedString = (value: unknown, max = TOKEN_MAX): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
/**
 * A JWT's claims, when `token` is one, decoded strictly: three canonical base64url parts (no padding, nothing a lenient
 * decoder would drop), claims that are valid UTF-8 JSON with no key twice, an object. Undefined otherwise.
 */
function claimsOf(token: string): Record<string, unknown> | undefined {
  const pieces = token.split(".");
  if (pieces.length !== 3 || pieces.some((piece) => !/^[A-Za-z0-9_-]+$/.test(piece))) return undefined;
  try {
    const bytes = Buffer.from(pieces[1]!, "base64url");
    if (bytes.toString("base64url") !== pieces[1]) return undefined;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.startsWith("\uFEFF")) return undefined;
    const claims: unknown = JSON.parse(text);
    return isFields(claims) && !hasDuplicateKeys(text) ? claims : undefined;
  } catch { return undefined; }
}
const AUTH_CLAIM = "https://api.openai.com/auth";
/**
 * Field `field` of the claims' OpenAI auth object. `ambiguous` when that object is there but no object, or the field is
 * there but no string: a store whose claims can be read two ways is no store.
 */
const authClaim = (claims: Record<string, unknown>, field: string): string | undefined | "ambiguous" => {
  if (!(AUTH_CLAIM in claims)) return undefined;
  const auth = claims[AUTH_CLAIM];
  if (!isFields(auth)) return "ambiguous";
  if (!(field in auth)) return undefined;
  return typeof auth[field] === "string" ? auth[field] : "ambiguous";
};
/** Times a store may hold, epoch ms: 2000-01-01 to 2100-01-01 (a number past them is no time a token has). */
const SANE_TIME = { from: 946_684_800_000, to: 4_102_444_800_000 };
const saneTime = (ms: number): boolean => Number.isFinite(ms) && ms >= SANE_TIME.from && ms <= SANE_TIME.to;
/** A JWT time claim (seconds) as epoch ms, when it is a sane one. */
const claimTime = (value: unknown): number | undefined => (typeof value === "number" && saneTime(value * 1000) ? value * 1000 : undefined);
/** `last_refresh` as Codex writes it (`2026-12-28T13:13:03.773876Z`): UTC, seconds, up to nine fraction digits. */
const LAST_REFRESH = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?Z$/;
function lastRefreshTime(value: string): number | undefined {
  const match = LAST_REFRESH.exec(value);
  if (!match) return undefined;
  const ms = Date.parse(`${match[1]}${match[2] ? match[2].slice(0, 4).padEnd(4, "0") : ""}Z`);
  return saneTime(ms) ? ms : undefined;
}
const printable = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= PUBLIC_MAX && !/[\0-\x1f\x7f]/.test(value);

/** The tokens of a store already checked (`parseChatgptStore`): what no account or shown field may echo. */
function tokensOf(text: string): string[] {
  const tokens = (JSON.parse(text) as { tokens: Record<string, string> }).tokens;
  return [tokens.access_token!, tokens.refresh_token!, tokens.id_token!];
}

/** Store `text`'s three tokens by name, when it is a store (what the plugin marks for the log's redaction). */
export function storeTokens(text: string | undefined): { access: string; refresh: string; id: string; expiresAt: number } | undefined {
  const store = storeOf(text);
  if (!store || text === undefined) return undefined;
  const [access, refresh, id] = tokensOf(text);
  return { access: access!, refresh: refresh!, id: id!, expiresAt: store.expiresAt };
}

/**
 * Store `text` parsed and checked as one: strict JSON with no key twice and no BOM, a ChatGPT store (no API key), its
 * tokens bounded strings (a refresh token that isn't blank), its access token a JWT with a finite expiry, its account id
 * one a key's marker can name, and every account claim agreeing with it. Whose and until when, or a fixed error that
 * quotes nothing of it. Its expiry may be past: whether it may be published is `publishable`'s to say.
 */
export function parseChatgptStore(text: string): ChatgptStore {
  if (typeof text !== "string" || text.length === 0 || Buffer.byteLength(text, "utf8") > STORE_MAX_BYTES || text.startsWith("\uFEFF")) throw refused();
  let store: unknown;
  try { store = JSON.parse(text); } catch { throw refused(); }
  if (!isFields(store) || hasDuplicateKeys(text)) throw refused();
  if (store.auth_mode !== "chatgpt" || (store.OPENAI_API_KEY !== undefined && store.OPENAI_API_KEY !== null)) throw refused();
  const tokens = store.tokens;
  if (!isFields(tokens)) throw refused();
  const { id_token: idToken, access_token: accessToken, refresh_token: refreshToken, account_id: accountId } = tokens;
  if (!boundedString(idToken) || !boundedString(accessToken) || !boundedString(refreshToken) || !refreshToken.trim()) throw refused();
  if (typeof accountId !== "string" || parseSubscriptionMarker(`${SUBSCRIPTION_PREFIX}${accountId}`) !== accountId) throw refused();
  const access = claimsOf(accessToken);
  const id = claimsOf(idToken);
  if (!access || !id) throw refused();
  const expiresAt = claimTime(access.exp);
  if (expiresAt === undefined) throw refused();
  if ("iat" in access && claimTime(access.iat) === undefined) throw refused();
  for (const claims of [access, id]) {
    const claimed = authClaim(claims, "chatgpt_account_id");
    if (claimed === "ambiguous" || (claimed !== undefined && claimed !== accountId)) throw refused();
  }
  const lastRefresh = store.last_refresh;
  if (lastRefresh !== undefined && lastRefresh !== null && (typeof lastRefresh !== "string" || lastRefreshTime(lastRefresh) === undefined)) throw refused();
  const secret = [accessToken, refreshToken, idToken];
  // Shown to the owner: bounded, printable, and never a piece of a token.
  const shown = (value: unknown) => printable(value) && !secret.some((token) => token.includes(value) || value.includes(token)) ? value : undefined;
  const email = shown(id.email);
  const planClaim = authClaim(id, "chatgpt_plan_type");
  const plan = planClaim === "ambiguous" ? undefined : shown(planClaim);
  const issuedAt = claimTime(access.iat);
  return {
    accountId, accessToken, expiresAt,
    ...(issuedAt !== undefined ? { issuedAt } : {}),
    ...(typeof lastRefresh === "string" ? { lastRefreshAt: lastRefreshTime(lastRefresh)! } : {}),
    ...(email ? { email } : {}), ...(plan ? { plan } : {}),
  };
}

/** Store `text`, parsed; undefined when it is none (malformed, absent). */
export function storeOf(text: string | undefined): ChatgptStore | undefined {
  if (text === undefined) return undefined;
  try { return parseChatgptStore(text); } catch { return undefined; }
}

/** Store `text` of account `accountId`, parsed; undefined when it is none (malformed, another account's, absent). */
export function storeOfAccountId(text: string | undefined, accountId: string): ChatgptStore | undefined {
  const store = storeOf(text);
  return store?.accountId === accountId ? store : undefined;
}

/** Whether `store` may be published now: its access token's usable cutoff is still ahead. */
export const publishable = (store: Pick<ChatgptStore, "expiresAt">, now: number): boolean => store.expiresAt - USABLE_MARGIN_MS > now;

/** Whether `content` is a ChatGPT auth store of account `accountId`, with the tokens that renew it (a backup's check). */
export function storeOfAccount(content: string, accountId: string): boolean {
  try {
    const auth = JSON.parse(content);
    // Expired access tokens remain portable: the dedicated refresh token renews them after restore.
    return auth.auth_mode === "chatgpt" && auth.tokens?.account_id === accountId && typeof auth.tokens?.access_token === "string" && !!auth.tokens.access_token && typeof auth.tokens?.refresh_token === "string" && !!auth.tokens.refresh_token.trim();
  } catch {
    return false;
  }
}

/** The plans a sign-in may say it is on (what the id token's `chatgpt_plan_type` names); any other is left unsaid. */
export const PLANS = ["free", "go", "plus", "pro", "team", "business", "enterprise", "edu"] as const;
export const knownPlan = (plan: string | undefined): string | undefined => (plan !== undefined && (PLANS as readonly string[]).includes(plan) ? plan : undefined);

/** The fields core reads of a store (its account, the owner's view of it): `SigninMetaFacts.fields`. */
export function storeFields(text: string): Record<string, unknown> | undefined {
  const store = storeOf(text);
  if (!store) return undefined;
  const plan = knownPlan(store.plan);
  return {
    account: store.accountId,
    ...(store.email === undefined ? {} : { email: store.email }),
    ...(plan === undefined ? {} : { subscriptionType: plan }),
    ...(store.lastRefreshAt === undefined ? {} : { renewedAt: store.lastRefreshAt }),
  };
}

/** The token values of a key's files (what no account or shown field may echo); none when its store doesn't parse. */
export function secretsOf(files: Readonly<Record<string, string>>): string[] {
  const text = files["auth.json"];
  return text !== undefined && storeOf(text) ? tokensOf(text) : [];
}

// ---- the renewal (the image's `codex`, as its agent user) ---------------------------------------------------------------

/** Where the renewal's Codex keeps the store in the VM (its `CODEX_HOME`): fixed, and in the VM only. */
export const RENEW_FOLDER = "/home/agent/.household-renew";
/** The driver's completion marker in that folder, written (atomically) only once Codex is gone. */
export const DONE_MARKER = ".household-done";
/**
 * What Codex is run with: Household's own sign-in, from the file, and nothing it doesn't need (plugin listings, update
 * checks: measured offline, P6.4a M6; the exchange needs only auth.openai.com).
 */
export const RENEW_CODEX_ARGS = [
  "app-server", "--stdio",
  "-c", 'forced_login_method="chatgpt"', "-c", 'model_provider="openai"', "-c", 'cli_auth_credentials_store="file"',
  "-c", "features.plugins=false", "-c", "features.remote_plugin=false", "-c", "features.apps=false", "-c", "check_for_update_on_startup=false",
] as const;
/** How long the guest gives the exchange before it stops Codex; it then reaps the group (at most 8 s) and says so. */
export const GUEST_DEADLINE_MS = 30_000;

/**
 * The guest-side driver (run as `bun -e`): writes stdin to `<folder>/auth.json` (0600), runs Codex's app-server in its
 * own process group, asks for one forced refresh, then stops and reaps the whole group (the image's `codex` is a wrapper
 * whose child is the real writer). Once the group is gone it writes the completion marker (`{word, changed}`, renamed
 * into place) and prints one word: `undispatched` (Codex never started: nothing was sent), `done` (Codex answered a
 * ChatGPT account), `failed` (it answered otherwise, or exited), `uncertain` (the inner deadline hit, or the group
 * would not go: no marker then). Nothing Codex prints is passed on.
 */
export function refreshDriver(folder: string = RENEW_FOLDER, deadlineMs: number = GUEST_DEADLINE_MS, command: readonly string[] = ["codex"]): string {
  return `
const fs = require("node:fs"), { spawn } = require("node:child_process"), readline = require("node:readline");
const folder = ${JSON.stringify(folder)}, deadline = ${deadlineMs}, max = ${STORE_MAX_BYTES};
const store = folder + "/auth.json", marker = folder + "/${DONE_MARKER}";
const command = ${JSON.stringify(command)}, args = ${JSON.stringify(RENEW_CODEX_ARGS)};
const say = (word) => { process.stdout.write(word + "\\n"); process.exit(0); };
const mark = (word) => {
  let changed = true;
  try { changed = !fs.readFileSync(store).equals(input); } catch {}
  try { fs.writeFileSync(marker + ".tmp", JSON.stringify({ word, changed }), { mode: 0o600 }); fs.renameSync(marker + ".tmp", marker); } catch {}
};
let input;
try { input = fs.readFileSync(0); } catch { say("undispatched"); }
if (!input || input.length === 0 || input.length > max) say("undispatched");
try {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.writeFileSync(store, input, { mode: 0o600, flag: "wx" });
} catch { say("undispatched"); }
const env = { CODEX_HOME: folder };
for (const name of ["PATH", "HOME", "LANG", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"]) if (process.env[name]) env[name] = process.env[name];
// The RPC's phase, advanced before each send: one initialize, one forced account read, then nothing (a repeated or late
// reply, or one after the shutdown began, is ignored: the refresh token is exchanged once).
let child, started = false, status, rpc = "init";
const group = (signal) => { try { process.kill(-child.pid, signal); } catch {} };
const alive = () => { try { process.kill(-child.pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function reap() {
  try { child.stdin.end(); } catch {}
  group("SIGTERM");
  for (let i = 0; i < 30 && alive(); i++) await sleep(100);
  if (alive()) group("SIGKILL");
  for (let i = 0; i < 50 && alive(); i++) await sleep(100);
  return !alive();
}
async function finish(word) {
  if (status) return;
  status = word;
  clearTimeout(timer);
  if (!(await reap())) say("uncertain");
  mark(word);
  say(word);
}
const never = () => { mark("undispatched"); say("undispatched"); };
try {
  child = spawn(command[0], [...command.slice(1), ...args], { cwd: folder, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
} catch { never(); }
child.on("error", () => { if (!started) never(); else void finish("failed"); });
child.on("spawn", () => { started = true; });
child.on("exit", () => { if (started) void finish("failed"); });
child.stdin.on("error", () => {});
const timer = setTimeout(() => { void finish("uncertain"); }, deadline);
const send = (packet) => { try { child.stdin.write(JSON.stringify(packet) + "\\n"); } catch {} };
readline.createInterface({ input: child.stdout }).on("line", (line) => {
  if (status) return;
  if (line.length > 1024 * 1024) return void finish("failed");
  let packet;
  try { packet = JSON.parse(line); } catch { return void finish("failed"); }
  if (packet.method !== undefined && packet.id !== undefined) {
    send({ id: packet.id, error: { code: -32601, message: "Auth-only client" } });
    return void finish("failed");
  }
  if (packet.id === 1 && rpc === "init") {
    rpc = "read";
    if (packet.error) return void finish("failed");
    send({ method: "initialized", params: {} });
    send({ id: 2, method: "account/read", params: { refreshToken: true } });
  } else if (packet.id === 2 && rpc === "read") {
    rpc = "done";
    void finish(!packet.error && packet.result && packet.result.account && packet.result.account.type === "chatgpt" ? "done" : "failed");
  }
});
send({ id: 1, method: "initialize", params: { clientInfo: { name: "household_auth", title: "Household auth", version: "0.1.0" } } });
`;
}

/** The renewal's exchange, pinned (core runs exactly this, once per lease): the driver, the store by stdin. */
export const EXCHANGE: readonly string[] = Object.freeze(["bun", "-e", refreshDriver()]);

// ---- the device sign-in -------------------------------------------------------------------------------------------------

/** The device page Codex's login sends the owner to (measured, codex-cli 0.178.0): the only link Household shows. */
export const DEVICE_PAGE = "https://auth.openai.com/codex/device";
/** A device code as Codex prints it (measured, `FRZT-9KQ2M`): four capitals or digits, a hyphen, four or five more. */
export const DEVICE_CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/;
/** Where the sign-in's Codex keeps its store in the VM (its `CODEX_HOME`), and its log: fixed, and in the VM only. */
export const LOGIN_FOLDER = "/home/agent/.household-signin";
export const LOGIN_LOG = "/home/agent/.household-signin.log";
/** Codex's own device sign-in, as Household always ran it: the arguments exactly, TOML quotes included. */
export const LOGIN_ARGS = ["-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"', "login", "--device-auth"] as const;

/**
 * The guest-side driver (run as `bun -e`): Codex's login with `LOGIN_ARGS`, its `CODEX_HOME` the sign-in folder (0700),
 * both its streams into the log (0600), nothing else of the VM's env but the path, home, language and proxies. Exits
 * with Codex's own status (1 when it could not start, or was killed).
 */
export function loginDriver(folder: string = LOGIN_FOLDER, log: string = LOGIN_LOG, command: readonly string[] = ["codex"]): string {
  return `
const fs = require("node:fs"), { spawn } = require("node:child_process");
const folder = ${JSON.stringify(folder)}, log = ${JSON.stringify(log)};
const command = ${JSON.stringify(command)}, args = ${JSON.stringify(LOGIN_ARGS)};
let out;
try {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  out = fs.openSync(log, "w", 0o600);
} catch { process.exit(1); }
const env = { CODEX_HOME: folder };
for (const name of ["PATH", "HOME", "LANG", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"]) if (process.env[name]) env[name] = process.env[name];
let child;
try { child = spawn(command[0], [...command.slice(1), ...args], { cwd: folder, env, stdio: ["ignore", out, out] }); } catch { process.exit(1); }
child.on("error", () => process.exit(1));
child.on("exit", (code) => process.exit(code === 0 ? 0 : 1));
process.on("SIGTERM", () => { try { child.kill("SIGTERM"); } catch {} });
`;
}

// Terminal colour codes, which start with the ESC control character.
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/**
 * What Codex's login has printed so far, read strictly (P6.4b H3): the device prompt once it is complete (the pinned
 * page alone on its line, one code of the measured shape alone on its line); `refused` when it shows anything else a
 * person could be sent to or asked to enter (another link, the page decorated, a second code); undefined while it is
 * not complete yet (a read can come between its lines).
 */
export function devicePrompt(output: string): { url: string; code: string } | "refused" | undefined {
  const text = output.replace(ANSI, "");
  const whole = text.slice(0, text.lastIndexOf("\n") + 1);
  // Anything after the last line break is a line still being written: nothing is accepted until it is whole (it may be
  // a second link or code that would refuse the prompt).
  if (text.slice(whole.length).trim()) return undefined;
  const links = whole.match(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi) ?? [];
  if (links.some((link) => link !== DEVICE_PAGE)) return "refused";
  const lines = whole.split(/\r?\n/).map((line) => line.trim());
  // The page alone on its line: a link inside a sentence (decorated, or a different line) is no prompt to pass on.
  if (links.length && !lines.includes(DEVICE_PAGE)) return "refused";
  const codes = new Set(whole.match(/\b[A-Z0-9]{3,}-[A-Z0-9]{3,}\b/g) ?? []);
  if (codes.size > 1) return "refused";
  const code = lines.find((line) => DEVICE_CODE.test(line));
  if (codes.size === 1 && code === undefined) return "refused";
  return links.length && code !== undefined ? { url: DEVICE_PAGE, code } : undefined;
}

// ---- what older releases left (P6.4a H8) --------------------------------------------------------------------------------

/**
 * What older builds left beside the stores: sign-in attempts never promoted (`.signin-XXXXXX`, removed whole, whatever
 * is in them), and the host refresher's scratch in a key's folder (`.household-auth-refresh-XXXXXX`, its store copy at
 * `home/auth.json`). Codex could replace the scratch's link with the newly rotated store before the host moved it back,
 * so a crash there could leave the only live refresh token: a distinct copy is kept, renamed once.
 */
export const LEGACY = Object.freeze({
  attempts: /^\.signin-[A-Za-z0-9]{6}$/,
  scratch: /^\.household-auth-refresh-[A-Za-z0-9]{6}$/,
  store: "auth.json",
  scratchStore: Object.freeze(["home", "auth.json"]),
  keptPrefix: ".household-auth-kept-",
  max: STORE_MAX_BYTES,
});

// ---- the shipped facts --------------------------------------------------------------------------------------------------

/**
 * What Household ships of the ChatGPT sign-in source (`SigninFacts`, read by Household's registry, which adds its
 * provider and the hosts its tokens may go to: the provider's names are the registry's to say).
 */
export const CODEX_CHATGPT = Object.freeze({
  id: "codex-chatgpt",
  service: "ChatGPT",
  // Its keys run on Codex alone (today's restriction): connector classification stays that harness's.
  harnesses: Object.freeze(["codex-app-server"]),
  marker: Object.freeze({ prefix: SUBSCRIPTION_PREFIX, account: ACCOUNT, label: "ChatGPT subscription" }),
  folder: "codex-auth",
  files: Object.freeze([
    Object.freeze({ name: "auth.json", maxBytes: STORE_MAX_BYTES, check: (text: string) => (storeOf(text) ? undefined : "not a ChatGPT sign-in Codex wrote") }),
  ]),
  canonical: "auth.json",
  // The store is its own metadata: its account and the owner's view of it are in its tokens' claims.
  meta: Object.freeze({ file: "auth.json", account: "account", email: "email", fields: storeFields }),
  connect: "device" as const,
  code: DEVICE_CODE,
  // The device page exactly: no query, no fragment.
  link: Object.freeze({ origin: "https://auth.openai.com", path: "/codex/device", params: Object.freeze({}), required: Object.freeze([]), query: /^$/ }),
  plans: PLANS,
  note: "Household ChatGPT subscription",
  // A verification decides by the candidate's own claims (its account): no command runs under a verify lease.
  status: Object.freeze([]),
  exchange: EXCHANGE,
  // The exchange takes the store itself by stdin: core binds its digest to the lease (a store saved meanwhile is kept).
  exchangeStdin: "canonical" as const,
  secrets: secretsOf,
  // What the gateway may serve of it: the access token alone.
  published: (canonical: string) => storeOf(canonical)?.accessToken,
  // The credential it carries (its refresh token): what tells a real replacement from the same store reformatted.
  credential: (canonical: string) => storeTokens(canonical)?.refresh,
  times: (canonical: string) => { const store = storeOf(canonical); return store ? { expiresAt: store.expiresAt } : undefined; },
  legacy: LEGACY,
  // Codex's account/read looks its workspace up on chatgpt.com after the exchange; refused, it only says it failed.
  vmExpectedMisses: Object.freeze([Object.freeze({ host: "chatgpt.com", port: 443 })]),
  about: Object.freeze(["It's Household's own ChatGPT sign-in: the Codex on this computer stays as it is. It is stored with Household and included in its backups."]),
  setup: Object.freeze({
    keyName: "chatgpt", recommended: true, connectors: "ChatGPT apps",
    description: "Plus or Pro, with a code on any device. Your bots can also get this account's ChatGPT apps.",
    help: "https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices",
  }),
  backup: Object.freeze({ kind: "files" as const, label: "Codex subscription", version: 1, paths: Object.freeze(["{key}/auth.json"]), legacy: true, accept: (_path: string, content: string, key: { account: string } | undefined) => key !== undefined && storeOfAccount(content, key.account) }),
});
