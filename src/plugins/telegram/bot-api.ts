import type { PluginLib } from "../../plugin-api/index.ts";
import { BOT_API, type TelegramRuntime } from "./runtime.ts";

/**
 * A failed Bot API call. `code` 0: no answer at all (network, timeout). Never carries the token. Its message is for the
 * bot that caused the call (a reply it must fix), so it is a `lib.userError`, told as it is: Telegram writes its
 * descriptions from fixed templates ("Bad Request: can't parse entities: …"); they are still cleaned of controls, cut
 * short and checked for credential shapes, as any provider's words.
 */
export interface TelegramError extends Error {
  readonly telegram: true;
  readonly method: string;
  readonly code: number;
  readonly description: string;
  /** Seconds Telegram asks to wait (429). */
  readonly retryAfter?: number;
  /**
   * A call that got no answer (code 0): why, as `ctx.net` said it, rebuilt from known parts (Telegram's host, a fixed
   * phrase, a transport code or a bounded number); none when it is not `ctx.net`'s or the caller cancelled. `description`
   * stays the short class: "unreachable" (nothing of it reached Telegram), "connection lost" (it may have), "no answer in
   * time".
   */
  readonly reason?: string;
  /** A call that got no answer (code 0): how long it ran before it failed, in ms. */
  readonly elapsedMs?: number;
}

/** How a call that got no answer failed: `ctx.net`'s words for it, if any, how long it ran, and whether it went nowhere. */
export interface NoAnswer {
  reason?: string;
  elapsedMs: number;
  /** `ctx.net` says nothing of it reached Telegram (its error's `unsent`): refused, not resolved, or not connected. */
  unsent?: boolean;
}

/**
 * A TelegramError: `lib.userError`'s, with what was refused. One that got no answer says why and after how long:
 * "Telegram getUpdates failed: connection lost (could not reach api.telegram.org (ECONNRESET), after 3.2 s)".
 */
export function telegramError(lib: PluginLib, method: string, code: number, description: string, retryAfter?: number, noAnswer?: NoAnswer): TelegramError {
  const clean = lib.sanitizeDescription(description);
  const reason = noAnswer?.reason ? lib.sanitizeDescription(noAnswer.reason, 200) : undefined;
  const detail = noAnswer ? ` (${[reason, `after ${(Math.max(0, noAnswer.elapsedMs) / 1000).toFixed(1)} s`].filter(Boolean).join(", ")})` : "";
  // How Household reads a failed post (`postFailure`, core/channel.ts). Nothing reached Telegram only when `ctx.net`
  // says so (`unsent`); a connection that failed otherwise (a reset after the request may have gone out), no answer in
  // time, an answer 200 that can't be read or Telegram's own trouble (5xx) may still have posted it; else it refused.
  const postFailure = code === 0 ? (noAnswer?.unsent === true ? "unreachable" : "uncertain") : code === 200 || code >= 500 ? "uncertain" : "refused";
  return Object.assign(lib.userError(`Telegram ${method} failed${code ? ` (${code})` : ""}: ${clean}${detail}`), {
    telegram: true as const, method, code, description: clean, postFailure,
    ...(retryAfter === undefined ? {} : { retryAfter }),
    ...(reason === undefined ? {} : { reason }),
    ...(noAnswer ? { elapsedMs: Math.max(0, noAnswer.elapsedMs) } : {}),
  });
}

/** The host every call goes to: the only one a reason ever names, whatever host a failure's words say. */
const HOST = new URL(BOT_API).host;

/** Error codes of the connection a reason may carry: the transport's and TLS's own, never one an upstream made up. */
const TRANSPORT_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH", "ENETDOWN", "ENETRESET", "EPIPE", "EADDRNOTAVAIL",
  "EAI_AGAIN", "EAI_FAIL", "ENOTFOUND", "EPROTO",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_REVOKED", "CERT_UNTRUSTED", "CERT_REJECTED", "CERT_SIGNATURE_FAILURE", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "HOSTNAME_MISMATCH", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_TLS_HANDSHAKE_TIMEOUT", "ERR_SSL_WRONG_VERSION_NUMBER",
]);

/** A number a reason may say: digits alone, within `max`. */
const bounded = (text: string, max: number): number | undefined => {
  const value = Number(text);
  return Number.isFinite(value) && value > 0 && value <= max ? value : undefined;
};

/**
 * Why `ctx.net` gave no answer, rebuilt from known parts only: a failure it made (a `lib.userError` in one of its
 * fixed forms, "plugin <label> could not reach <host>…") is told as that form, naming Telegram's host, with a
 * transport code from `TRANSPORT_CODES` or a bounded number at most. Nothing of the failure's own text is copied, so no
 * form of the token can come through it. Anything else says nothing: the class and the time alone.
 */
function netReason(lib: PluginLib, error: unknown): string | undefined {
  if (!(error instanceof Error) || Object.getPrototypeOf(error) !== Object.getPrototypeOf(lib.userError(""))) return undefined;
  const form = /^plugin .{1,100}? (could not reach|may not reach|could not read) \S{1,300}?( \(([A-Z0-9_]{1,40})\))?(?:: (.{1,200}))?$/.exec(error.message);
  if (!form) return undefined;
  const [, verb, withCode, code, tail] = form;
  if (withCode !== undefined) return verb === "could not reach" && tail === undefined && TRANSPORT_CODES.has(code!) ? `could not reach ${HOST} (${code})` : undefined;
  if (verb === "could not reach") {
    if (tail === "its name does not resolve") return `could not reach ${HOST}: its name does not resolve`;
    const seconds = /^the request took longer than (\d{1,3}(?:\.\d{1,3})?) s$/.exec(tail ?? "")?.[1];
    const within = seconds === undefined ? undefined : bounded(seconds, 300);
    return within === undefined ? undefined : `could not reach ${HOST}: the request took longer than ${within} s`;
  }
  if (verb === "may not reach" && tail === "it resolves to an address that is not public") return `may not reach ${HOST}: ${tail}`;
  if (verb === "could not read") {
    const bytes = /^its answer is larger than (\d{1,10}) bytes$/.exec(tail ?? "")?.[1];
    const within = bytes === undefined ? undefined : bounded(bytes, 256 * 1024 * 1024);
    return within === undefined ? undefined : `could not read ${HOST}: its answer is larger than ${within} bytes`;
  }
  return undefined;
}

/**
 * The class of a call that got no answer: cancelled by its caller or out of time ("no answer in time"), else a failure to
 * reach Telegram ("unreachable"), told as "connection lost" by `noAnswerError` unless `ctx.net` says nothing was sent.
 */
export const noAnswerClass = (error: unknown, aborted: boolean): string =>
  aborted || /longer than|timed? ?out|abort/i.test(String((error as Error)?.message ?? error)) ? "no answer in time" : "unreachable";

/**
 * A call that got no answer, in its class (`words`), with how long it ran since `started` and why (`netReason`, the
 * bot's token taken out all the same by `redact`); cancelled by its caller (`aborted`), never why: the caller's reason
 * is its own.
 */
export function noAnswerError(lib: PluginLib, method: string, words: string, error: unknown, started: number, aborted: boolean, redact: (text: string) => string): TelegramError {
  const reason = aborted ? undefined : netReason(lib, error);
  // Read as data, an own property of `ctx.net`'s error (errors cross Household's wrapping as they are).
  const unsent = !aborted && !!error && typeof error === "object" && Object.hasOwn(error, "unsent") && (error as { unsent?: unknown }).unsent === true;
  // "Unreachable" says nothing reached Telegram (a bot may send it again): only when `ctx.net` says so.
  const shown = words === "unreachable" && !unsent ? "connection lost" : words;
  return telegramError(lib, method, 0, shown, undefined, { ...(reason === undefined ? {} : { reason: redact(reason) }), elapsedMs: Date.now() - started, ...(unsent ? { unsent } : {}) });
}

/** Whether `error` is a TelegramError (by what it carries: errors cross Household's wrapping as they are). */
export const isTelegramError = (error: unknown): error is TelegramError =>
  !!error && typeof error === "object" && (error as { telegram?: unknown }).telegram === true && typeof (error as { code?: unknown }).code === "number";

/**
 * `promise`, or a rejection as soon as `signal` aborts: a request Household parks once the plugin is off (it never
 * settles after Household stops) never holds up the poller that is stopping.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason ?? new Error("aborted"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then((value) => { signal.removeEventListener("abort", stop); resolve(value); }, (error: unknown) => { signal.removeEventListener("abort", stop); reject(error); });
  });
}

/**
 * The Bot API's methods that only read (getMe, getFile, getChat…, and getUpdates, whose offset a second call confirms
 * again, nothing more): sent twice, they do no harm, so `ctx.net` tries one again when its connection fails before any
 * answer (`idempotent`). Any other method (a post, an edit, a delete) is tried again only when nothing of it was sent.
 */
const READS = /^get[A-Z]/;

/** A success's envelope; a failure's is read field by field (`failure`). */
interface Answer<T> {
  ok: boolean;
  result?: T;
}

/**
 * Thin Bot API client (JSON or multipart POST), through `ctx.net.fetch` to Telegram's host only. The token is in every
 * URL, so no URL, and no error that may hold one, leaves: Household's errors name the host alone, and the token is
 * marked for redaction besides.
 */
export class BotApi {
  /**
   * Its requests whose transport has not let them go yet, a cancelled one too (`untilAborted` gives up on it at once):
   * what a poller waits for before it lets its bot's lock go (`settled`).
   */
  private readonly inFlight = new Set<Promise<unknown>>();

  /** Resolves once every request of this bot under way now has been let go by its transport (answered, failed, cancelled). */
  settled(): Promise<void> {
    return Promise.allSettled([...this.inFlight]).then(() => undefined);
  }

  /** `request`, kept among `inFlight` until it settles. */
  private tracked<T>(request: Promise<T>): Promise<T> {
    const settling = request.then(() => undefined, () => undefined);
    this.inFlight.add(settling);
    void settling.then(() => this.inFlight.delete(settling));
    return request;
  }

  constructor(
    private readonly runtime: TelegramRuntime,
    private readonly token: string,
  ) {
    const id = token.split(":")[0] ?? "";
    runtime.mark(id, token);
  }

  async call<T>(method: string, params: object, { timeoutMs = 30_000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    const started = Date.now();
    let response: Response;
    try {
      response = await untilAborted(this.tracked(this.runtime.fetch(`${BOT_API}/bot${this.token}/${method}`, {
        method: "POST",
        ...(params instanceof FormData ? {} : { headers: { "content-type": "application/json" } }),
        body: params instanceof FormData ? params : JSON.stringify(params),
        timeoutMs,
        idempotent: READS.test(method),
        ...(signal ? { signal } : {}),
      })), signal);
    } catch (error) {
      const aborted = signal?.aborted === true;
      throw this.noAnswer(method, noAnswerClass(error, aborted), error, started, aborted);
    }
    // Its body read as the request was: an abort ends the wait for it at once (a channel stopped mid-body never holds up
    // `leave`, nor the reload waiting on it), while the read itself stays tracked until it settles (`settled`).
    let answer: Answer<T> | null;
    try { answer = (await untilAborted(this.tracked(response.json().catch(() => ({ ok: false }))), signal)) as Answer<T> | null; }
    catch (error) { throw this.noAnswer(method, "no answer in time", error, started, true); }
    if (answer?.ok === true) return answer.result as T;
    throw this.failure(method, response.status, answer);
  }

  /**
   * A refusal's envelope, checked field by field (it comes off the network): a code that is no integer is not
   * Telegram's, so the HTTP status stands for it; a wait that is no positive number is none; a description that
   * is no string says nothing. The description then loses this bot's token in any form it may echo, before
   * it is cleaned as any provider's words.
   */
  private failure(method: string, status: number, answer: unknown): TelegramError {
    const envelope = answer && typeof answer === "object" ? answer as Record<string, unknown> : {};
    const code = Number.isSafeInteger(envelope.error_code) ? envelope.error_code as number : status;
    const parameters = envelope.parameters && typeof envelope.parameters === "object" ? envelope.parameters as Record<string, unknown> : {};
    const retryAfter = typeof parameters.retry_after === "number" && Number.isFinite(parameters.retry_after) && parameters.retry_after > 0 ? parameters.retry_after : undefined;
    const description = typeof envelope.description === "string" ? this.redacted(envelope.description) : "unreadable answer";
    return telegramError(this.runtime.lib, method, code, description, retryAfter);
  }

  /**
   * A call that got no answer, in its class (`words`), with how long it ran since `started` and why (`netReason`, this
   * bot's token taken out all the same); cancelled by its caller (`aborted`), never why: the caller's reason is its own.
   */
  private noAnswer(method: string, words: string, error: unknown, started: number, aborted: boolean): TelegramError {
    return noAnswerError(this.runtime.lib, method, words, error, started, aborted, (text) => this.redacted(text));
  }

  /** `text` without this bot's token, in any form, or its secret part alone. */
  private redacted(text: string): string {
    return this.runtime.lib.redact(text, [this.token, this.token.slice(this.token.indexOf(":") + 1)]);
  }

  /** A file Telegram keeps for the bot (`getFile`'s `file_path`), read to its end; over `max` bytes, refused (413). */
  async file(path: string, max: number, signal: AbortSignal): Promise<Uint8Array> {
    const { lib } = this.runtime;
    const started = Date.now();
    const failed = (error: unknown) => this.noAnswer("file", signal.aborted ? "no answer in time" : "unreachable", error, started, signal.aborted);
    let response: Response;
    try {
      // The host caps the body well above `max`, so a larger file is refused here, by its size, not by the host.
      response = await untilAborted(this.tracked(this.runtime.fetch(`${BOT_API}/file/bot${this.token}/${encodeURI(path)}`, { signal, timeoutMs: 120_000, maxBytes: max + 1024 * 1024, idempotent: true })), signal);
    } catch (error) {
      throw failed(error);
    }
    const tooBig = () => telegramError(lib, "file", 413, `over ${max} bytes`);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw telegramError(lib, "file", response.status, "refused");
    }
    if (Number(response.headers.get("content-length") ?? 0) > max) {
      await response.body?.cancel().catch(() => {});
      throw tooBig();
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > max) throw tooBig();
        chunks.push(chunk);
      }
    } catch (error) {
      if (isTelegramError(error)) throw error;
      throw failed(error);
    }
    return Buffer.concat(chunks);
  }
}
