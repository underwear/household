import type { TelegramError } from "./bot-api.ts";
import type { TelegramRuntime } from "./runtime.ts";

/**
 * What makes two failed polls the same failure: the method, Telegram's code and words, and why it got no answer; never
 * how long it ran (a reset after 1.2 s and one after 3.4 s are one failure).
 */
export const failureKind = (error: TelegramError): string => [error.method, error.code, error.description, error.reason ?? ""].join(" ");

/**
 * How a Telegram poller (a channel's bot, an inbox's source) tells its failures in the log. A long poll fails now and
 * then (a reset connection, a 502, no answer in time) and the next try works, so the first failure in a row is an info
 * line, with its cause and how long the poll ran: it shows in `house logs`, not among its problems. The second in a row
 * is an ERROR, and so is each one after it that fails otherwise than the one before (the same failure again is not
 * said again, as it never was). A poll that works after an ERROR says so once, with how many failed. A log that fails
 * itself changes nothing: polling goes on.
 */
export class PollFailures {
  /** Polls failed in a row. */
  private failures = 0;
  /** Whether this row of failures has said an ERROR. */
  private errored = false;
  /** The kind of the last failure (`failureKind`, or the words of one that is no TelegramError). */
  private last?: string;

  /** `who`: whose polling, the start of each line (`telegram workspace work`). */
  constructor(private readonly log: TelegramRuntime["log"], private readonly who: string) {}

  /** A poll failed: `kind` is what makes it the same failure as another, `words` what the line says of it. */
  failed(kind: string, words: string): void {
    this.failures += 1;
    const first = this.failures === 1;
    const again = this.errored && kind === this.last;
    this.last = kind;
    if (!first) this.errored = true;
    try {
      if (first) this.log.info(`${this.who}: ${words}`);
      else if (!again) this.log.error(`${this.who}: ${words}`);
    } catch { /* the log itself failing must not stop polling */ }
  }

  /** A poll worked: after an ERROR, one line that it polls again; after a single failure, nothing more. */
  succeeded(): void {
    const { failures, errored } = this;
    this.failures = 0;
    this.errored = false;
    this.last = undefined;
    if (!errored) return;
    try { this.log.info(`${this.who}: polling again after ${failures} failures`); } catch { /* as above */ }
  }
}
