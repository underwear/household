import type { PluginFetchInit } from "../../plugin-api/index.ts";

/*
 * Slack's Web API as the connector calls it: every request through `ctx.net.fetch` (to Slack's declared hosts only, each
 * address screened; no redirect followed: one is an error, as any other answer that is not 2xx), within 30 s, its answer
 * read up to 512 KiB. Slack's own words never leave here: an error it names is kept by its name, any other is
 * `request_failed`.
 */

/** A request to Slack: `ctx.net.fetch`. */
export type SlackFetch = (url: string | URL, init?: PluginFetchInit) => Promise<Response>;
export class SlackReadError extends Error {
  constructor(readonly reason: string, readonly retryAfter?: number) {
    super(reason === "ratelimited" ? `Slack rate limit; retry after ${retryAfter ?? 60} seconds` : reason === "response_too_large" ? "Slack response too large (over 512 KiB); ask for fewer items with a smaller limit or count" : `Slack request failed (${reason})`);
  }
}
export async function slackRead(fetcher: SlackFetch, token: string, method: string, params: Record<string, string | number | boolean> = {}, signal?: AbortSignal) {
  const url = new URL(`https://slack.com/api/${method}`);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, String(value));
  const response = await fetcher(url, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 30_000, ...(signal ? { signal } : {}) });
  return slackResponse(response);
}
/** A Slack write as it goes out, all but its token: what an approved change is rebuilt to (and pinned as), never stored. */
export interface SlackWire { method: "POST"; url: string; headers: Record<string, string>; body: string }
/** A write method's request from its parameters: the same parameters give the same request, byte for byte. */
export function slackWriteRequest(method: string, params: Record<string, unknown>): SlackWire {
  // getUploadURLExternal accepts form data, unlike the JSON-capable write methods.
  const form = method === "files.getUploadURLExternal";
  return {
    method: "POST", url: `https://slack.com/api/${method}`, headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8" },
    body: form ? new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString() : JSON.stringify(params),
  };
}
/** Sends a write as built (`slackWriteRequest`), with the token. */
export async function slackSend(fetcher: SlackFetch, token: string, request: SlackWire, signal?: AbortSignal) {
  return slackResponse(await fetcher(request.url, { method: request.method, headers: { authorization: `Bearer ${token}`, ...request.headers }, body: request.body, timeoutMs: 30_000, ...(signal ? { signal } : {}) }));
}
export async function slackWrite(fetcher: SlackFetch, token: string, method: string, params: Record<string, unknown>, signal?: AbortSignal) {
  return slackSend(fetcher, token, slackWriteRequest(method, params), signal);
}
/** Slack's OAuth endpoint (a sign-in's code, a rotating token's refresh): no client secret, PKCE or the refresh token instead. */
export async function slackOAuth(fetcher: SlackFetch, params: Record<string, string>, signal?: AbortSignal) {
  return slackResponse(await fetcher("https://slack.com/api/oauth.v2.access", { method: "POST", body: new URLSearchParams(params), timeoutMs: 30_000, ...(signal ? { signal } : {}) }));
}
/**
 * The errors Slack answers a method with (`ok: false`) that Household names: each a refusal, the method not carried
 * out. Any other error is named `request_failed` (Slack's `fatal_error` among them, after which part of a change may
 * have happened).
 */
export const SLACK_REFUSALS: readonly string[] = ["invalid_grant", "invalid_refresh_token", "invalid_code", "invalid_auth", "token_revoked", "token_expired", "account_inactive", "missing_scope", "not_authed", "channel_not_found", "not_in_channel", "file_not_found", "thread_not_found", "ratelimited", "already_reacted", "no_reaction", "invalid_name", "message_not_found", "cant_update_message", "cant_delete_message", "edit_window_closed", "user_not_found", "users_not_found", "usergroup_not_found", "invalid_arguments", "file_uploads_disabled", "file_too_large"];
async function slackResponse(response: Response) {
  if (!response.ok) {
    await response.body?.cancel();
    const retry = Number(response.headers.get("retry-after"));
    throw new SlackReadError(response.status === 429 ? "ratelimited" : `http_${response.status}`, Number.isFinite(retry) && retry > 0 ? retry : 60);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new SlackReadError("empty_response");
  const chunks: Uint8Array[] = []; let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      length += value.length;
      if (length > 512 * 1024) throw new SlackReadError("response_too_large");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new SlackReadError("invalid_response"); }
  if (!data || data.ok !== true) {
    throw new SlackReadError(SLACK_REFUSALS.includes(data?.error) ? data.error : "request_failed");
  }
  return { data, scopes: (response.headers.get("x-oauth-scopes") ?? "").split(",").map(s => s.trim()).filter(Boolean) };
}
