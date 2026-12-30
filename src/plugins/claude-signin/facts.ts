/*
 * What Household ships of Claude sign-ins (p68-design.md §2.1): the files a key's folder holds and their byte formats,
 * the marker, the code, the pinned link, the commands a renewal and a verification run, and the words. Pure data and
 * functions, no imports: Household's registry (`LEGACY_GRANTS["claude-signin"].signinSource`, app/plugins.ts) reads
 * them whatever the plugin's state, and the plugin formats what it hands core with the same functions.
 *
 * What Claude Code does with such a login (measured 2026-11-12 on 2.1.296, held since): its access token lasts 8 hours;
 * every renewal rotates both tokens, the old ones dying at once; the refresh token ends about 29 days after the sign-in,
 * renewals not moving that day. Its login prints a link to open and takes back a code (`<code>#<state>`).
 */

/** A key's value for a Claude sign-in Household holds: a reference, no credential. */
export const SIGNIN_PREFIX = "claude-signin:";
/** The account a key names: its organization's id. */
export const ACCOUNT = /^[A-Za-z0-9_-]{1,128}$/;
/** The scopes a renewal asks for again when the stored ones say none (what a full login has). */
export const SIGNIN_SCOPES = "user:inference user:mcp_servers";

/** Claude Code's credentials file (`.credentials.json`), as Household keeps it. */
export interface ClaudeCredentials {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** When the sign-in itself ends (epoch ms): renewals cannot go past it. */
  refreshTokenExpiresAt?: number;
  scopes: string[];
  subscriptionType?: string;
}

/** Whose a sign-in is, from `claude auth status`. */
export interface ClaudeAccount {
  orgId: string;
  email?: string;
  orgName?: string;
  subscriptionType?: string;
}

const json = (text: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch { return undefined; }
};

/** The credentials in Claude Code's file, checked; undefined otherwise (never anything of the file in words). */
export function parseCredentials(text: string): ClaudeCredentials | undefined {
  const oauth = json(text)?.claudeAiOauth as Record<string, unknown> | undefined;
  if (!oauth || typeof oauth !== "object") return undefined;
  const ok = typeof oauth.accessToken === "string" && oauth.accessToken.startsWith("sk-ant-oat") && /^[\x21-\x7e]{16,4096}$/.test(oauth.accessToken)
    && typeof oauth.refreshToken === "string" && oauth.refreshToken.startsWith("sk-ant-ort") && /^[\x21-\x7e]{16,4096}$/.test(oauth.refreshToken)
    && typeof oauth.expiresAt === "number" && Number.isFinite(oauth.expiresAt)
    && Array.isArray(oauth.scopes) && oauth.scopes.every((scope) => typeof scope === "string" && /^[\x21-\x7e]{1,128}$/.test(scope));
  if (!ok) return undefined;
  return {
    accessToken: oauth.accessToken as string, refreshToken: oauth.refreshToken as string, expiresAt: oauth.expiresAt as number, scopes: [...(oauth.scopes as string[])],
    ...(typeof oauth.refreshTokenExpiresAt === "number" && Number.isFinite(oauth.refreshTokenExpiresAt) ? { refreshTokenExpiresAt: oauth.refreshTokenExpiresAt } : {}),
    ...(typeof oauth.subscriptionType === "string" ? { subscriptionType: oauth.subscriptionType } : {}),
  };
}

/** The file Claude Code reads, from what Household keeps: the byte format v0.26 writes and reads. */
export function credentialsFile(credentials: ClaudeCredentials): string {
  return `${JSON.stringify({ claudeAiOauth: credentials }, null, 2)}\n`;
}

/** `claude auth status` (JSON) as Household keeps it; undefined when it is not a claude.ai sign-in. */
export function parseStatus(text: string): ClaudeAccount | undefined {
  const at = text.indexOf("{");
  if (at < 0) return undefined;
  const status = json(text.slice(at));
  if (!status || status.loggedIn !== true || status.authMethod !== "claude.ai" || typeof status.orgId !== "string" || !ACCOUNT.test(status.orgId)) return undefined;
  return {
    orgId: status.orgId,
    ...(typeof status.email === "string" ? { email: status.email } : {}),
    ...(typeof status.orgName === "string" ? { orgName: status.orgName } : {}),
    ...(typeof status.subscriptionType === "string" ? { subscriptionType: status.subscriptionType } : {}),
  };
}

/** The plans a sign-in may say it is on (what `claude auth status` names); any other is left unsaid. */
export const PLANS = ["free", "pro", "max", "team", "enterprise"] as const;
export const knownPlan = (plan: string | undefined): string | undefined => (plan !== undefined && (PLANS as readonly string[]).includes(plan) ? plan : undefined);

/**
 * The metadata file (`account.json`): the organization, and what the owner is shown. The email goes under `ownerEmail`,
 * never `email`: v0.26 says `email` in its bots' chats (its reminders), so a downgrade must not find one written here (M4).
 */
export function metaFile(account: ClaudeAccount, renewedAt?: number): string {
  const plan = knownPlan(account.subscriptionType);
  return `${JSON.stringify({
    orgId: account.orgId,
    ...(account.email === undefined ? {} : { ownerEmail: account.email }),
    ...(account.orgName === undefined ? {} : { orgName: account.orgName }),
    ...(plan === undefined ? {} : { subscriptionType: plan }),
    ...(renewedAt === undefined ? {} : { renewedAt }),
  }, null, 2)}\n`;
}

/** The fields `account.json` may hold (v0.26's `email` among them: its pairs are adopted as they are). */
const META_FIELDS = new Set(["orgId", "ownerEmail", "email", "orgName", "subscriptionType", "renewedAt"]);

/** Why `text` is not an `account.json` Household keeps (shape only), or undefined. */
export function metaProblem(text: string): string | undefined {
  const meta = json(text);
  if (!meta) return "not a JSON object";
  if (typeof meta.orgId !== "string" || !ACCOUNT.test(meta.orgId)) return "no organization";
  for (const [field, value] of Object.entries(meta)) {
    if (!META_FIELDS.has(field)) return "a field it doesn't keep";
    if (field === "renewedAt" ? typeof value !== "number" || !Number.isFinite(value) : typeof value !== "string") return "a field of another type";
  }
  return undefined;
}

/** The token values of a key's files (what no account or shown field may echo). */
export function secretsOf(files: Readonly<Record<string, string>>): string[] {
  const credentials = parseCredentials(files["credentials.json"] ?? "");
  return credentials ? [credentials.accessToken, credentials.refreshToken] : [];
}

// ---- the commands a sign-in VM runs (the image's `claude`, as its agent user) ------------------------------------------

/** Where a renewal's Claude Code keeps what it gets: a folder of the VM's own, made afresh. */
export const RENEW_DIR = "/home/agent/.household-renew";

/**
 * The renewal's exchange, the way Claude Code itself offers (`CLAUDE_CODE_OAUTH_REFRESH_TOKEN` with `claude auth
 * login`): the refresh token and the scopes go in by stdin, never on a command line. The old tokens die in that moment.
 */
export const EXCHANGE: readonly string[] = Object.freeze(["sh", "-c", `set -e; umask 077; rm -rf ${RENEW_DIR}; mkdir -p ${RENEW_DIR}; IFS= read -r token; IFS= read -r scopes
CLAUDE_CONFIG_DIR=${RENEW_DIR} CLAUDE_CODE_OAUTH_REFRESH_TOKEN="$token" CLAUDE_CODE_OAUTH_SCOPES="$scopes" claude auth login >/dev/null 2>&1`]);
/** What the exchange wrote, read back. */
export const READ_BACK: readonly string[] = Object.freeze(["cat", `${RENEW_DIR}/.credentials.json`]);
/** Whose the renewal's new tokens are: `claude auth status` where its login just wrote them. */
export const RENEW_STATUS: readonly string[] = Object.freeze(["env", `CLAUDE_CONFIG_DIR=${RENEW_DIR}`, "claude", "auth", "status"]);
/** Where Claude Code itself learns whose a sign-in is (the account and organization its `auth status` shows). */
export const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
/**
 * The reviewed check of a verification (a candidate left waiting by a cut renewal, §3.6): the provider asked, for the
 * candidate's own access token, whose it is. Not `claude auth status` in a clean folder: that Claude Code (measured on
 * the pinned 2.1.354, QA v28rb H1) reads the organization from a `.claude.json` such a folder lacks, starts the
 * profile fetch and exits before its answer, so through a proxy with any latency it never names one (0 of 20 at
 * 50–300 ms). Nor that folder seeded with the organization Household expects: the check would echo our own claim.
 * So the same request Claude Code makes, by the image's `curl` (no curlrc, HTTPS only, no redirect, bounded well
 * within the status budget), through the VM's proxy to the source's declared host; the token goes in by stdin as the
 * header line (`forVerification`), never on a command line, and the refresh token never enters the VM. curl writes
 * the final HTTP status after the body, on a line of its own (`STATUS_MARK`). Only a clean 200 profile for that token
 * names the organization (`parseProfile`); anything else leaves the candidate pending, never decided either way.
 */
export const VERIFY: readonly string[] = Object.freeze([
  "curl", "-q", "--silent", "--show-error", "--fail", "--proto", "=https", "--max-redirs", "0",
  "--connect-timeout", "10", "--max-time", "25", "-H", "@-", "-H", "Content-Type: application/json",
  "--write-out", "\\nhousehold-http-status:%{http_code}\\n", PROFILE_URL,
]);
/** What curl writes after the body (`--write-out`): this, the final status's three digits, a line break, at the very end. */
export const STATUS_MARK = "household-http-status:";

/** What a verification hands in by stdin: the candidate's access token as its header line, nothing else of it. */
export function forVerification(text: string): string | undefined {
  const credentials = parseCredentials(text);
  // `parseCredentials` admits printable ASCII alone (no space, CR or LF): one header line, nothing a second could hide in.
  return credentials ? `Authorization: Bearer ${credentials.accessToken}\n` : undefined;
}

/**
 * Whose a token is, from what `VERIFY` printed (what Claude Code stores as `oauthAccount.organizationUuid` and its
 * `auth status` shows as `orgId`), or undefined: anything ambiguous stays undecided (v0.28 gate review).
 * - The last line is curl's own status line, and it says 200: a redirect's body (curl exits 0 on one) or any other
 *   status decides nothing.
 * - The body before it is one JSON object with no key twice anywhere (`JSON.parse` would keep the last one quietly).
 * - No explicit error: no top-level `error`, no `type: "error"`.
 * - Its top-level `organization` is an object whose `uuid` is an account id. Other fields are allowed; a nested
 *   `organization` anywhere else is never read.
 */
export function parseProfile(output: string): Pick<ClaudeAccount, "orgId"> | undefined {
  const tail = `\n${STATUS_MARK}200\n`;
  if (!output.endsWith(tail) || output.indexOf(STATUS_MARK) !== output.length - tail.length + 1) return undefined;
  const profile = strictObject(output.slice(0, -tail.length));
  if (!profile || "error" in profile || profile.type === "error") return undefined;
  const organization = profile.organization;
  if (!organization || typeof organization !== "object" || Array.isArray(organization)) return undefined;
  const uuid = (organization as Record<string, unknown>).uuid;
  return typeof uuid === "string" && ACCOUNT.test(uuid) ? { orgId: uuid } : undefined;
}

/** `text` (whitespace around it allowed) as a JSON object when it is exactly one, with no key twice in any object; else undefined. */
export function strictObject(text: string): Record<string, unknown> | undefined {
  let at = 0;
  const ws = () => { while (at < text.length && " \t\n\r".includes(text[at]!)) at++; };
  const fail = (): never => { throw new SyntaxError("not strict JSON"); };
  const string = (): string => {
    const start = at;
    if (text[at++] !== '"') fail();
    for (;;) {
      if (at >= text.length) fail();
      const c = text[at++]!;
      if (c === '"') break;
      if (c === "\\") { at++; continue; }
      if (c < " ") fail();
    }
    return JSON.parse(text.slice(start, at)) as string;
  };
  const value = (depth: number): unknown => {
    if (depth > 64) fail();
    ws();
    const c = text[at];
    if (c === "{") {
      at++;
      const out: Record<string, unknown> = {};
      const seen = new Set<string>();
      ws();
      if (text[at] === "}") { at++; return out; }
      for (;;) {
        ws();
        const key = string();
        if (seen.has(key)) fail();
        seen.add(key);
        ws();
        if (text[at++] !== ":") fail();
        Object.defineProperty(out, key, { value: value(depth + 1), enumerable: true, configurable: true, writable: true });
        ws();
        const next = text[at++];
        if (next === "}") return out;
        if (next !== ",") fail();
      }
    }
    if (c === "[") {
      at++;
      const out: unknown[] = [];
      ws();
      if (text[at] === "]") { at++; return out; }
      for (;;) {
        out.push(value(depth + 1));
        ws();
        const next = text[at++];
        if (next === "]") return out;
        if (next !== ",") fail();
      }
    }
    if (c === '"') return string();
    const literal = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(at, at + 64));
    if (!literal) fail();
    at += literal![0].length;
    return JSON.parse(literal![0]);
  };
  try {
    const parsed = value(0);
    ws();
    if (at !== text.length || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch { return undefined; }
}

// ---- the sign-in's link ------------------------------------------------------------------------------------------------

/**
 * The link Claude Code's login prints (measured on the pinned 2.1.354, p68b notes): a short link (`claude.ai`'s
 * authorize path with one opaque part), or the long form on `claude.com/cai` naming Claude Code's own client and its
 * manual callback. Either, checked by core against these pins.
 */
export const LINK_PINS = Object.freeze([
  Object.freeze({ origin: "https://claude.ai", path: "/oauth/authorize", params: Object.freeze({}), required: Object.freeze([]), query: /^z-[A-Za-z0-9_-]{43}$/ }),
  Object.freeze({
    origin: "https://claude.com", path: "/cai/oauth/authorize",
    params: Object.freeze({ client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e", redirect_uri: "https://platform.claude.com/oauth/code/callback" }),
    required: Object.freeze(["code_challenge", "state"]),
  }),
]);
/** Where a pane shows the link (it prints it whole when the pane is wide enough). */
export const LINK = /https:\/\/claude\.(?:com|ai)\/[^\s"'<>]*oauth\/authorize\?[^\s"'<>]+/;
/** The code the person brings back from Claude's page: `<code>#<state>`, nothing a shell or tmux would read. */
export const CODE = /^[A-Za-z0-9_-]{8,512}(?:#[A-Za-z0-9_-]{8,512})?$/;

// ---- the shipped facts -------------------------------------------------------------------------------------------------

/**
 * What Household ships of the Claude sign-in source (`SigninFacts`, read by Household's registry, which adds its
 * provider and the hosts its tokens may go to: the provider's names are the registry's to say).
 */
export const CLAUDE_SIGNIN = Object.freeze({
  id: "claude-signin",
  service: "Claude",
  // Its keys run on Claude Code alone (today's restriction): connector classification stays that harness's.
  harnesses: Object.freeze(["claude-code-tmux"]),
  marker: Object.freeze({ prefix: SIGNIN_PREFIX, account: ACCOUNT, label: "Claude sign-in" }),
  folder: "claude-auth",
  files: Object.freeze([
    Object.freeze({ name: "credentials.json", maxBytes: 65_536, check: (text: string) => (parseCredentials(text) ? undefined : "not Claude Code's credentials") }),
    Object.freeze({ name: "account.json", maxBytes: 4096, check: metaProblem }),
  ]),
  canonical: "credentials.json",
  meta: Object.freeze({ file: "account.json", account: "orgId", email: "ownerEmail", orgName: "orgName", legacyEmail: "email" }),
  code: CODE,
  link: LINK_PINS,
  plans: PLANS,
  note: "Claude sign-in",
  // v0.26's note, made from the provider's answer: `Claude sign-in: <email> · <org>`.
  legacyNote: /^Claude sign-in: [^\n]*$/,
  status: VERIFY,
  exchange: EXCHANGE,
  secrets: secretsOf,
  // What the gateway may serve of it: the access token alone.
  published: (canonical: string) => parseCredentials(canonical)?.accessToken,
  // The credential it carries (its refresh token): what tells a real replacement from the same file reformatted.
  credential: (canonical: string) => parseCredentials(canonical)?.refreshToken,
  remindDays: 5,
  times: (canonical: string) => {
    const credentials = parseCredentials(canonical);
    return credentials ? { expiresAt: credentials.expiresAt, ...(credentials.refreshTokenExpiresAt === undefined ? {} : { endsAt: credentials.refreshTokenExpiresAt }) } : undefined;
  },
  about: Object.freeze([
    "Your bots can use this Claude account's connectors (Drive, Jira…), as that account.",
    "Household keeps it fresh; about once a month Claude ends it and Household asks you to sign in again.",
    "It's Household's own sign-in: your Claude on this computer stays as it is.",
  ]),
  setup: Object.freeze({ keyName: "claude", recommended: true, connectors: "claude.ai connectors", description: "Pro, Max or Team. Your bots also get this account's claude.ai connectors. Sign in again about once a month." }),
  backup: Object.freeze({ kind: "excluded" as const, label: "Claude sign-in", why: "each renewal (every few hours) kills the tokens before it, so a copy is dead within hours" }),
});
