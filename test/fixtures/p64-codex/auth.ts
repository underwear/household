// FROZEN: P6.4's ChatGPT store reader (`git show household-p68a:src/agent-adapters/codex-app-server/auth.ts`, the release
// that would have been v0.27), its imports pointed at today's core and nothing else changed; plus its keeper's `storeOf`
// (renewals.ts). The old reader of P6.9's release gate (old-reader fixtures, re-upgrade). Never edit its behaviour.
import type { SubscriptionMarker } from "../../../src/core/agent";

/** A reference to a host-managed subscription, containing no credential. */
export const SUBSCRIPTION_PREFIX = "codex-chatgpt:";

export function parseSubscriptionMarker(value: string): string | undefined {
  if (!value.startsWith(SUBSCRIPTION_PREFIX)) return undefined;
  const account = value.slice(SUBSCRIPTION_PREFIX.length);
  return /^[A-Za-z0-9_-]{1,128}$/.test(account) ? account : undefined;
}
export const codexAccountId = parseSubscriptionMarker;

/** How a key of a subscription Household holds is told from a credential (the source's marker, `SourceUse.marker`). */
export const SUBSCRIPTION_MARKER: SubscriptionMarker = { prefix: SUBSCRIPTION_PREFIX, account: parseSubscriptionMarker, label: "ChatGPT subscription" };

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

/** Whether `store` may be published now: its access token's usable cutoff is still ahead. */
export const publishable = (store: Pick<ChatgptStore, "expiresAt">, now: number): boolean => store.expiresAt - USABLE_MARGIN_MS > now;


/** Store `text` of account `accountId`, parsed; undefined when it is none (malformed, another account's, absent). (P6.4's renewals.ts) */
export function storeOf(text: string | undefined, accountId: string): ChatgptStore | undefined {
  if (text === undefined) return undefined;
  try {
    const store = parseChatgptStore(text);
    return store.accountId === accountId ? store : undefined;
  } catch { return undefined; }
}
