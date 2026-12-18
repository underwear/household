import { HouseholdError } from "../../core/errors";
import { redactValues, sanitizeDescription } from "../../core/redact";

/**
 * A failed Bot API call. `code` 0: no answer at all (network, timeout). Never carries the token. Its message is
 * for the bot that caused the call (a reply it must fix): Telegram writes its descriptions from fixed templates
 * ("Bad Request: can't parse entities: …"); they are still cleaned of controls, cut short and checked for
 * credential shapes, as any provider's words.
 */
export class TelegramError extends HouseholdError {
  readonly description: string;
  constructor(
    readonly method: string,
    readonly code: number,
    description: string,
    /** Seconds Telegram asks to wait (429). */
    readonly retryAfter?: number,
  ) {
    const clean = sanitizeDescription(description);
    super(`Telegram ${method} failed${code ? ` (${code})` : ""}: ${clean}`);
    this.description = clean;
  }
}

/** A success's envelope; a failure's is read field by field (`failure`). */
interface Answer<T> {
  ok: boolean;
  result?: T;
}

/** Thin Bot API client (JSON or multipart POST). The token is in every URL, so no URL, and no error that may hold one, leaves. */
export class BotApi {
  constructor(
    private readonly token: string,
    private readonly base = "https://api.telegram.org",
  ) {}

  async call<T>(method: string, params: object, { timeoutMs = 30_000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    let response: Response;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      response = await fetch(`${this.base}/bot${this.token}/${method}`, {
        method: "POST",
        ...(params instanceof FormData ? {} : { headers: { "content-type": "application/json" } }),
        body: params instanceof FormData ? params : JSON.stringify(params),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      const name = (error as Error).name;
      throw new TelegramError(method, 0, name === "TimeoutError" || name === "AbortError" ? "no answer in time" : "unreachable");
    }
    const answer = (await response.json().catch(() => ({ ok: false }))) as Answer<T> | null;
    if (answer?.ok === true) return answer.result as T;
    throw this.failure(method, response.status, answer);
  }

  /**
   * A refusal's envelope, checked field by field (it comes off the network): a code that is no integer is not
   * Telegram's, so the HTTP status stands for it; a wait that is no positive number is none; a description that
   * is no string says nothing. The description then loses this bot's token in any form it may echo, before
   * TelegramError cleans it as any provider's words.
   */
  private failure(method: string, status: number, answer: unknown): TelegramError {
    const envelope = answer && typeof answer === "object" ? answer as Record<string, unknown> : {};
    const code = Number.isSafeInteger(envelope.error_code) ? envelope.error_code as number : status;
    const parameters = envelope.parameters && typeof envelope.parameters === "object" ? envelope.parameters as Record<string, unknown> : {};
    const retryAfter = typeof parameters.retry_after === "number" && Number.isFinite(parameters.retry_after) && parameters.retry_after > 0 ? parameters.retry_after : undefined;
    const description = typeof envelope.description === "string" ? redactValues(envelope.description, [this.token, this.token.slice(this.token.indexOf(":") + 1)]) : "unreadable answer";
    return new TelegramError(method, code, description, retryAfter);
  }

  /** A file Telegram keeps for the bot (`getFile`'s `file_path`), read to its end; over `max` bytes, refused (413). */
  async file(path: string, max: number, signal: AbortSignal): Promise<Uint8Array> {
    const failed = () => new TelegramError("file", 0, signal.aborted ? "no answer in time" : "unreachable");
    let response: Response;
    try {
      response = await fetch(`${this.base}/file/bot${this.token}/${encodeURI(path)}`, { signal });
    } catch {
      throw failed();
    }
    const tooBig = () => new TelegramError("file", 413, `over ${max} bytes`);
    if (!response.ok) throw new TelegramError("file", response.status, "refused");
    if (Number(response.headers.get("content-length") ?? 0) > max) throw tooBig();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > max) throw tooBig();
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      throw failed();
    }
    return Buffer.concat(chunks);
  }
}
