import type { SubscriptionMarker } from "../../core/agent";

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
/** A JWT's claims, when `token` is one (three base64url parts, JSON claims); undefined otherwise. */
function claimsOf(token: string): Record<string, unknown> | undefined {
  const pieces = token.split(".");
  if (pieces.length !== 3 || pieces.some((piece) => !/^[A-Za-z0-9_-]+$/.test(piece))) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(pieces[1]!, "base64url").toString("utf8"));
    return isFields(claims) ? claims : undefined;
  } catch { return undefined; }
}
const authClaim = (claims: Record<string, unknown>, field: string): unknown => {
  const auth = claims["https://api.openai.com/auth"];
  return isFields(auth) ? auth[field] : undefined;
};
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
  if (typeof access.exp !== "number" || !Number.isFinite(access.exp) || access.exp <= 0) throw refused();
  for (const claims of [access, id]) {
    const claimed = authClaim(claims, "chatgpt_account_id");
    if (claimed !== undefined && claimed !== accountId) throw refused();
  }
  const lastRefresh = store.last_refresh;
  if (lastRefresh !== undefined && lastRefresh !== null && (typeof lastRefresh !== "string" || !Number.isFinite(Date.parse(lastRefresh)))) throw refused();
  const secret = [accessToken, refreshToken, idToken];
  // Shown to the owner: bounded, printable, and never a piece of a token.
  const shown = (value: unknown) => printable(value) && !secret.some((token) => token.includes(value) || value.includes(token)) ? value : undefined;
  const email = shown(id.email);
  const plan = shown(authClaim(id, "chatgpt_plan_type"));
  const issuedAt = typeof access.iat === "number" && Number.isFinite(access.iat) ? access.iat * 1000 : undefined;
  return {
    accountId, accessToken, expiresAt: access.exp * 1000,
    ...(issuedAt !== undefined ? { issuedAt } : {}),
    ...(typeof lastRefresh === "string" ? { lastRefreshAt: Date.parse(lastRefresh) } : {}),
    ...(email ? { email } : {}), ...(plan ? { plan } : {}),
  };
}

/** Whether `store` may be published now: its access token's usable cutoff is still ahead. */
export const publishable = (store: Pick<ChatgptStore, "expiresAt">, now: number): boolean => store.expiresAt - USABLE_MARGIN_MS > now;
