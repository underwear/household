import type { PluginLib } from "../../plugin-api/index.ts";
import type { SlackRuntime } from "./runtime.ts";
import type { SlackTransport } from "./transport.ts";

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
 * A refused Web API call: only Slack's error code is kept (checked to be one), never the request or the answer, which
 * carry the token and message bodies. Its message is for the bot whose call it refused (a `lib.userError`).
 */
export interface SlackError extends Error {
  readonly slack: true;
  readonly code: string;
}

/** A SlackError of `code`: `lib.userError`'s, with the code it carries. */
export const slackError = (lib: Pick<PluginLib, "userError">, code: string, postFailure?: "unreachable" | "uncertain" | "refused"): SlackError =>
  Object.assign(lib.userError(`Slack refused the call: ${code}${SLACK_HINTS[code] ? ` (${SLACK_HINTS[code]})` : ""}`), { slack: true as const, code, ...(postFailure ? { postFailure } : {}) });

/** Whether `error` is a SlackError (by what it carries: errors cross Household's wrapping as they are). */
export const isSlackError = (error: unknown): error is SlackError =>
  !!error && typeof error === "object" && (error as { slack?: unknown }).slack === true && typeof (error as { code?: unknown }).code === "string";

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
  /** The request failed with no answer: `unsent` when it never reached Slack (its name, a refused connection). */
  | { kind: "request"; unsent?: true }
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
  } catch (error) {
    // Never reached Slack (no address, the connection refused, or failed before anything was written: `ctx.net`'s
    // `unsent`, an own property of its error): it was not sent. Anything else (a time-out, a cut connection) may have.
    const flagged = !!error && typeof error === "object" && Object.hasOwn(error, "unsent") && (error as { unsent?: unknown }).unsent === true;
    const unsent = flagged || /does not resolve|may not reach|\((ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EAI_FAIL|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EHOSTDOWN|EADDRNOTAVAIL)\)/.test(error instanceof Error ? error.message : "");
    return unsent ? { kind: "request", unsent: true } : { kind: "request" };
  }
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

/**
 * The Web API with a bot token, through the runtime's transport (`ctx.net`): Slack's refusals as `SlackError`, a 429
 * that says when as `RateLimited`, never retried. `apiBase`: Slack's own unless a test gives its fake's.
 */
export class SlackWebApi implements SlackApi {
  private readonly base: string;
  private readonly transport: SlackTransport;
  constructor(private readonly token: string, private readonly runtime: Pick<SlackRuntime, "lib" | "transport">, apiBase: string = SLACK_API, private readonly timeoutMs = 15_000) {
    this.base = apiBase.endsWith("/") ? apiBase : `${apiBase}/`;
    this.transport = runtime.transport;
  }
  async call<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const outcome = await slackCall(this.transport, this.base, this.token, method, params, this.timeoutMs);
    if (outcome.kind === "ok") return outcome.data as T;
    if (outcome.kind === "rate-limited" && outcome.retryAfter !== undefined) throw new this.runtime.lib.RateLimited(outcome.retryAfter * 1000);
    const code = outcome.kind === "refused" ? outcome.error : undefined;
    // How a failed post reads (`postFailure`, core/channel.ts): one with no answer, or an answer that can't be read or
    // isn't 200, may still have been posted; one that never reached Slack was not; else Slack refused it.
    // A refusal is Slack's own code; one with none (an answer that could not be read as JSON) may still have posted it.
    const coded = typeof code === "string" && /^[a-z_]{1,80}$/.test(code);
    const postFailure = outcome.kind === "request" ? (outcome.unsent ? "unreachable" : "uncertain") : outcome.kind === "refused" && coded ? "refused" : outcome.kind === "rate-limited" ? "refused" : "uncertain";
    throw slackError(this.runtime.lib, coded ? code : "request_failed", postFailure);
  }
}

/** A status card's call: Slack's refusals that leave no card to edit as `StatusGone` (the card is posted again). */
export async function statusCall<T>(lib: Pick<PluginLib, "StatusGone">, call: () => Promise<T>): Promise<T> {
  try { return await call(); }
  catch (error) {
    if (isSlackError(error) && ["message_not_found", "cant_update_message", "cant_delete_message", "channel_not_found", "not_in_channel", "is_archived", "invalid_blocks", "invalid_auth", "token_revoked"].includes(error.code)) throw new lib.StatusGone(error.message);
    throw error;
  }
}
