import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseChatgptStore, publishable, STORE_MAX_BYTES } from "./auth";

export interface LocalCodexAuth {
  accountId: string;
  accessToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** When the access token was issued (its `iat`), epoch milliseconds; absent when it doesn't say. */
  issuedAt?: number;
  /** When Codex last renewed the store (auth.json's `last_refresh`), epoch milliseconds; absent when unknown. */
  lastRefreshAt?: number;
}

const invalid = () => new Error("Codex ChatGPT authentication is unavailable or invalid; sign in to Codex again");

/**
 * The store in `home` (a sign-in attempt's own folder), checked as a renewal's are (`parseChatgptStore`) and usable now.
 * Host-only: never send this result to a pet, config response, or log. No API-key fallback.
 */
export async function readLocalCodexAuth(accountId?: string, options: { home?: string; now?: number } = {}): Promise<LocalCodexAuth> {
  try {
    if (!options.home) throw invalid();
    // Bounded and strictly decoded: a byte that isn't UTF-8 is refused, never repaired into what gets promoted.
    const bytes = await readFile(join(options.home, "auth.json"));
    if (bytes.length > STORE_MAX_BYTES) throw invalid();
    const store = parseChatgptStore(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    if (accountId !== undefined && store.accountId !== accountId) throw invalid();
    if (!publishable(store, options.now ?? Date.now())) throw invalid();
    return {
      accountId: store.accountId, accessToken: store.accessToken, expiresAt: store.expiresAt,
      ...(store.issuedAt !== undefined ? { issuedAt: store.issuedAt } : {}),
      ...(store.lastRefreshAt !== undefined ? { lastRefreshAt: store.lastRefreshAt } : {}),
    };
  } catch {
    // JSON parse errors can quote token contents; filesystem and protocol errors can expose host paths.
    throw invalid();
  }
}

/** No inherited API keys, provider/base-URL overrides, proxy, config, or workspace: the host's device sign-in's env. */
export function codexAuthEnvironment(home: string, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = { CODEX_HOME: home };
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (source[key]) env[key] = source[key]!;
  }
  return env;
}
