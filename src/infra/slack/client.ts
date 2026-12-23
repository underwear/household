export type SlackFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;
export class SlackReadError extends Error {
  constructor(readonly reason: string, readonly retryAfter?: number) {
    super(reason === "ratelimited" ? `Slack rate limit; retry after ${retryAfter ?? 60} seconds` : reason === "response_too_large" ? "Slack response too large (over 512 KiB); ask for fewer items with a smaller limit or count" : `Slack request failed (${reason})`);
  }
}
export async function slackRead(fetcher: SlackFetch, token: string, method: string, params: Record<string, string | number | boolean> = {}, signal?: AbortSignal) {
  const url = new URL(`https://slack.com/api/${method}`);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, String(value));
  const response = await fetcher(url, { headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]) });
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
  return slackResponse(await fetcher(request.url, { method: request.method, headers: { authorization: `Bearer ${token}`, ...request.headers }, body: request.body, redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]) }));
}
export async function slackWrite(fetcher: SlackFetch, token: string, method: string, params: Record<string, unknown>, signal?: AbortSignal) {
  return slackSend(fetcher, token, slackWriteRequest(method, params), signal);
}
export async function slackOAuth(fetcher: SlackFetch, params: Record<string, string>) {
  return slackResponse(await fetcher("https://slack.com/api/oauth.v2.access", { method: "POST", body: new URLSearchParams(params), redirect: "error", signal: AbortSignal.timeout(30_000) }));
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
