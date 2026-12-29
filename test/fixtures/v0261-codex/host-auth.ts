// FROZEN: v0.26.1's ChatGPT sign-in reader and host refresher (`git show v0.26.1:src/agent-adapters/codex-app-server/host-auth.ts`
// for `readLocalCodexAuth` and `refreshFile`, `…/credential-source.ts` for `codexSigninInfo` and the attempts' sweep), kept
// to what reads and rewrites a key's store; the host Codex process (`runCodexAuthServer`) is the caller's `run`. The old
// reader of P6.9's release gate (old-reader fixtures, re-upgrade). Never edit its behaviour.
import { chmod, lstat, mkdtemp, mkdir, readdir, readFile, rename, rm, stat, symlink } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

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

/** Host-only: never send this result to a pet, config response, or log. No API-key fallback. */
export async function readLocalCodexAuth(accountId?: string, options: { home?: string; now?: number } = {}): Promise<LocalCodexAuth> {
  try {
    if (!options.home) throw invalid();
    const auth = JSON.parse(await readFile(join(options.home, "auth.json"), "utf8"));
    if (auth.auth_mode !== "chatgpt" || !auth.tokens || typeof auth.tokens.account_id !== "string" || !auth.tokens.account_id) throw invalid();
    if (accountId !== undefined && auth.tokens.account_id !== accountId) throw invalid();
    const accessToken = auth.tokens.access_token;
    if (typeof accessToken !== "string") throw invalid();
    const pieces = accessToken.split(".");
    if (pieces.length !== 3 || pieces.some((piece) => !/^[A-Za-z0-9_-]+$/.test(piece))) throw invalid();
    const claims = JSON.parse(Buffer.from(pieces[1]!, "base64url").toString("utf8"));
    const expiresAt = claims.exp * 1000;
    if (typeof claims.exp !== "number" || !Number.isFinite(expiresAt) || expiresAt <= (options.now ?? Date.now())) throw invalid();
    const claimedAccount = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
    if (claimedAccount !== undefined && claimedAccount !== auth.tokens.account_id) throw invalid();
    const issuedAt = typeof claims.iat === "number" && Number.isFinite(claims.iat) ? claims.iat * 1000 : undefined;
    const lastRefreshAt = typeof auth.last_refresh === "string" ? Date.parse(auth.last_refresh) : Number.NaN;
    return {
      accountId: auth.tokens.account_id, accessToken, expiresAt,
      ...(issuedAt !== undefined ? { issuedAt } : {}),
      ...(Number.isFinite(lastRefreshAt) ? { lastRefreshAt } : {}),
    };
  } catch {
    // JSON parse errors can quote token contents; filesystem and protocol errors can expose host paths.
    throw invalid();
  }
}

/** v0.26.1's refresh of one store (`refreshFile`): the host Codex (`run`) given a scratch home whose auth.json links to it. */
export async function refreshFile(source: string, run: (home: string, cwd: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(dirname(source), ".household-auth-refresh-"));
  const home = join(root, "home");
  const linked = join(home, "auth.json");
  try {
    await mkdir(home, { mode: 0o700 });
    const before = await stat(source);
    await symlink(source, linked);
    await run(home, root);
    // Some CLI versions atomically replace auth.json rather than writing through its symlink. Move the
    // newly refreshed store back, without reading/copying refresh tokens or leaving a second credential file.
    const updated = await lstat(linked);
    if (!updated.isSymbolicLink()) {
      const after = await stat(source);
      if (!updated.isFile() || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.size !== after.size) throw invalid();
      await chmod(linked, 0o600);
      await rename(linked, source);
    }
  } catch {
    throw invalid();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Whose a ChatGPT sign-in is (its id token's email and plan) and when its token runs out, for the key list; undefined when unreadable. */
export function codexSigninInfo(root: string, name: string): { email?: string; subscriptionType?: string; expiresAt: number } | undefined {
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

/** Where each sign-in attempt writes, beside the stores: nothing of it is a key's until it is promoted. */
const ATTEMPT_PREFIX = ".signin-";

/** The attempts' folders left in `root` (`ATTEMPT_PREFIX`) removed (v0.26.1's start). */
export async function clearAttempts(root: string): Promise<void> {
  let names: string[] = [];
  try { names = await readdir(root); } catch { return; }
  for (const each of names) if (each.startsWith(ATTEMPT_PREFIX)) await rm(join(root, each), { recursive: true, force: true }).catch(() => {});
}
