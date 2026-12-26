import type { PluginFetchInit } from "../../plugin-api/index.ts";

/**
 * Household's OAuth client (a public client: its metadata is distributable; user credentials are never bundled): its
 * own, unless the daemon's environment names another (`ctx.hostEnv`, the variable it read before it was a plugin,
 * legacy-granted).
 */
export function microsoftClient(env: Readonly<Record<string, string | undefined>> = {}) {
  return { id: env.HOUSEHOLD_MICROSOFT_CLIENT_ID ?? "db38d3fa-318d-4940-910f-56e7cf1506be" };
}
export const MICROSOFT_AUTHORITY = "https://login.microsoftonline.com/common/oauth2/v2.0";
/** A request to Microsoft: `ctx.net.fetch` (to its declared hosts only, each address screened; no redirect followed). */
export type MicrosoftFetch = (url: string | URL, init?: PluginFetchInit) => Promise<Response>;
export class MicrosoftHttpError extends Error {
  constructor(readonly status: number, readonly reason?: string, readonly retryAfter?: string) { super(`Microsoft request failed (${status})`); }
}
export async function microsoftText(response: Response, max = 256 * 1024): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) throw new Error("Microsoft response too large; request fewer results");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}
/**
 * A JSON answer of Microsoft's, within 30 s (a redirect is not followed: it is an error, as any other non-2xx), of at
 * most 256 KiB; an empty one is `{ done: true }`.
 */
export async function microsoftJson(fetcher: MicrosoftFetch, url: string | URL, init: PluginFetchInit = {}) {
  const response = await fetcher(url, { timeoutMs: 30_000, ...init });
  const raw = await microsoftText(response);
  if (!response.ok) {
    let reason: string | undefined;
    try { const e = JSON.parse(raw).error; if (typeof e === "string") reason = e; } catch {}
    const retry = response.headers.get("retry-after");
    throw new MicrosoftHttpError(response.status, reason, retry && /^\d{1,8}$/.test(retry) ? retry : undefined);
  }
  return raw.trim() ? JSON.parse(raw) : { done: true };
}
