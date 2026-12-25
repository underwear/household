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
}

/** A TelegramError: `lib.userError`'s, with what was refused. */
export function telegramError(lib: PluginLib, method: string, code: number, description: string, retryAfter?: number): TelegramError {
  const clean = lib.sanitizeDescription(description);
  return Object.assign(lib.userError(`Telegram ${method} failed${code ? ` (${code})` : ""}: ${clean}`), { telegram: true as const, method, code, description: clean, ...(retryAfter === undefined ? {} : { retryAfter }) });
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
  constructor(
    private readonly runtime: TelegramRuntime,
    private readonly token: string,
  ) {
    const id = token.split(":")[0] ?? "";
    runtime.mark(id, token);
  }

  async call<T>(method: string, params: object, { timeoutMs = 30_000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    const { lib } = this.runtime;
    let response: Response;
    try {
      response = await untilAborted(this.runtime.fetch(`${BOT_API}/bot${this.token}/${method}`, {
        method: "POST",
        ...(params instanceof FormData ? {} : { headers: { "content-type": "application/json" } }),
        body: params instanceof FormData ? params : JSON.stringify(params),
        timeoutMs,
        ...(signal ? { signal } : {}),
      }), signal);
    } catch (error) {
      throw telegramError(lib, method, 0, signal?.aborted || /longer than|timed? ?out|abort/i.test(String((error as Error)?.message ?? error)) ? "no answer in time" : "unreachable");
    }
    const answer = (await response.json().catch(() => ({ ok: false }))) as Answer<T> | null;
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
    const description = typeof envelope.description === "string" ? this.runtime.lib.redact(envelope.description, [this.token, this.token.slice(this.token.indexOf(":") + 1)]) : "unreadable answer";
    return telegramError(this.runtime.lib, method, code, description, retryAfter);
  }

  /** A file Telegram keeps for the bot (`getFile`'s `file_path`), read to its end; over `max` bytes, refused (413). */
  async file(path: string, max: number, signal: AbortSignal): Promise<Uint8Array> {
    const { lib } = this.runtime;
    const failed = () => telegramError(lib, "file", 0, signal.aborted ? "no answer in time" : "unreachable");
    let response: Response;
    try {
      // The host caps the body well above `max`, so a larger file is refused here, by its size, not by the host.
      response = await untilAborted(this.runtime.fetch(`${BOT_API}/file/bot${this.token}/${encodeURI(path)}`, { signal, timeoutMs: 120_000, maxBytes: max + 1024 * 1024 }), signal);
    } catch {
      throw failed();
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
      throw failed();
    }
    return Buffer.concat(chunks);
  }
}
