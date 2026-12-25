import { RateLimited, StatusGone } from "../../core/channel";
import { HouseholdError } from "../../core/errors";
import { bunTransport, type SlackTransport } from "./transport";

export interface SlackApi {
  call<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
}

/** What a bot can do about Slack's commonest refusals. */
const SLACK_HINTS: Record<string, string> = {
  not_in_channel: "the bot is not a member of this channel; ask your human to invite it",
  is_archived: "the channel is archived; ask your human to unarchive it or use another channel",
  channel_not_found: "the channel does not exist or the bot cannot see it",
};

/**
 * Only Slack's error code is kept (checked to be one), never the request or the answer: a request carries the token and
 * message bodies. The code is for the bot whose call it refused.
 */
export class SlackError extends HouseholdError {
  constructor(readonly code: string) { super(`Slack refused the call: ${code}${SLACK_HINTS[code] ? ` (${SLACK_HINTS[code]})` : ""}`); }
}

export const SLACK_API = "https://slack.com/api/";

/**
 * How a Web API call ended, as Slack's SDK (`@slack/web-api` 8.3) told them apart: an answer with `ok` (`data`), a
 * refusal (`ok` false or missing: `error` is Slack's code, or the text that came instead of JSON), a 429 (`retryAfter`
 * in seconds, when the header says a number), another status (`http`), no answer at all (`request`: unreachable, timed
 * out), or an answer that could not be read (`broken`: cut short, JSON that is not an object).
 */
export type SlackOutcome =
  | { kind: "ok"; data: Record<string, unknown> }
  | { kind: "refused"; error: unknown }
  | { kind: "rate-limited"; retryAfter?: number }
  | { kind: "http" }
  | { kind: "request" }
  | { kind: "broken" };

/** Retry-After in whole seconds, as the SDK read it (`parseInt`): undefined when it is not a number. */
function retryAfter(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (header === null) return undefined;
  const seconds = Number.parseInt(header, 10);
  return Number.isNaN(seconds) ? undefined : seconds;
}

/**
 * A Web API method's parameters as the SDK sent them: form fields, objects and arrays as JSON, undefined and null left
 * out (`node:querystring`'s escaping is `encodeURIComponent`'s).
 */
export function slackForm(params: Record<string, unknown>): string {
  return Object.entries(params).flatMap(([key, value]) => {
    if (value === undefined || value === null) return [];
    const text = typeof value === "string" ? value : typeof value === "number" ? (Number.isFinite(value) ? String(value) : "") : typeof value === "boolean" ? String(value) : JSON.stringify(value);
    return [`${encodeURIComponent(key)}=${encodeURIComponent(text)}`];
  }).join("&");
}

/** One Web API call with `token`: a form POST to `base` + `method`, its answer told apart as `SlackOutcome`. */
export async function slackCall(transport: SlackTransport, base: string, token: string, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<SlackOutcome> {
  let response: Response;
  try {
    response = await transport.fetch(`${base}${method}`, {
      method: "POST", timeoutMs, body: slackForm(params),
      headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
    });
  } catch { return { kind: "request" }; }
  try {
    if (response.status === 429) {
      await response.body?.cancel().catch(() => {});
      const seconds = retryAfter(response);
      return seconds === undefined ? { kind: "rate-limited" } : { kind: "rate-limited", retryAfter: seconds };
    }
    if (response.status !== 200) { await response.body?.cancel().catch(() => {}); return { kind: "http" }; }
    const text = await response.text();
    let data: unknown;
    try { data = JSON.parse(text); } catch { data = { ok: false, error: text }; }
    // The SDK failed on an answer that is not an object (null, a string); an array it read as a refusal.
    if (typeof data !== "object" || data === null) return { kind: "broken" };
    const answer = data as Record<string, unknown>;
    if (answer.response_metadata === undefined) answer.response_metadata = {};
    // A `null` one fails as it did in the SDK, once a header is to go in it.
    const metadata = answer.response_metadata as Record<string, unknown>;
    const scopes = response.headers.get("x-oauth-scopes");
    if (scopes !== null) metadata.scopes = scopes.trim().split(/\s*,\s*/);
    const accepted = response.headers.get("x-accepted-oauth-scopes");
    if (accepted !== null) metadata.acceptedScopes = accepted.trim().split(/\s*,\s*/);
    const seconds = retryAfter(response);
    if (seconds !== undefined) metadata.retryAfter = seconds;
    return answer.ok ? { kind: "ok", data: answer } : { kind: "refused", error: answer.error };
  } catch { return { kind: "broken" }; }
}

/** The Web API with a bot token: Slack's refusals as `SlackError`, a 429 that says when as `RateLimited`, never retried. */
export class SlackWebApi implements SlackApi {
  private readonly base: string;
  constructor(private readonly token: string, apiBase: string = SLACK_API, private readonly transport: SlackTransport = bunTransport(), private readonly timeoutMs = 15_000) {
    this.base = apiBase.endsWith("/") ? apiBase : `${apiBase}/`;
  }
  async call<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const outcome = await slackCall(this.transport, this.base, this.token, method, params, this.timeoutMs);
    if (outcome.kind === "ok") return outcome.data as T;
    if (outcome.kind === "rate-limited" && outcome.retryAfter !== undefined) throw new RateLimited(outcome.retryAfter * 1000);
    const code = outcome.kind === "refused" ? outcome.error : undefined;
    throw new SlackError(typeof code === "string" && /^[a-z_]{1,80}$/.test(code) ? code : "request_failed");
  }
}

export async function statusCall<T>(call: () => Promise<T>): Promise<T> {
  try { return await call(); }
  catch (error) {
    if (error instanceof SlackError && ["message_not_found", "cant_update_message", "cant_delete_message", "channel_not_found", "not_in_channel", "is_archived", "invalid_blocks", "invalid_auth", "token_revoked"].includes(error.code)) throw new StatusGone(error.message);
    throw error;
  }
}
