import { HouseholdError } from "../core/errors";
import { redactSecrets } from "../core/redact";
import { errorRef, internalErrorText } from "../infra/mcp-server";

/**
 * What a bot may be told when something it asked for fails, wherever it is told (a tool's answer, a notice, a
 * card, a message's header): a `HouseholdError`'s message, which is written for it, and nothing else of any other
 * error, which may name host paths, hosts or credentials. Such an error is logged for the owner under a ref, and
 * the bot gets only that ref.
 */

/** Who failed at what, in Household's own names (never redacted: no error text goes into them). */
export interface FailureContext { house: string; pet: string; what: string }
export interface Failure extends FailureContext { ref: string; error: unknown }

/** Writes a failure to the owner's log (`failureLog`). Never throws. */
export type FailureLog = (failure: Failure) => void;

export interface BotErrors {
  /** What the bot may read of `error`: its message if a `HouseholdError`, else `internalErrorText` with the ref it is logged under. */
  text(error: unknown, context: FailureContext): string;
  /** Logs `error` under a new ref, whatever it is, and returns the ref: for a message of Household's own that cites it. */
  report(error: unknown, context: FailureContext): string;
}

/** An error as text, whatever was thrown (an object whose `toString` throws too). */
export function describeError(error: unknown): string {
  try {
    if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
    return String(error);
  } catch {
    return "[an error that cannot be shown as text]";
  }
}

/**
 * The owner's log of failures. Each line names the bot, what failed and the ref, then the error with every secret
 * Household knows for that bot (`secrets`: the config's, and a scout's own for its run), in their encoded forms
 * too, and every credential shape taken out. The
 * ref never passes through redaction, so it always matches what the bot was told. When the error cannot be
 * described or redacted, the line has the ref alone; when `log` fails, `fallback` gets that (stderr: the service's
 * own log); nothing is swallowed silently.
 */
export function failureLog(
  log: (text: string, failure: Failure) => void,
  secrets: (house: string, pet: string) => Iterable<string> = () => [],
  fallback: (text: string) => void = (text) => { process.stderr.write(`${text}\n`); },
): FailureLog {
  return (failure) => {
    const head = `bot ${failure.house}/${failure.pet}: ${failure.what} failed (ref ${failure.ref})`;
    let line: string;
    try { line = `${head}: ${redactSecrets(describeError(failure.error), secrets(failure.house, failure.pet))}`; }
    catch { line = `${head}: [details withheld: they could not be redacted]`; }
    try { log(line, failure); } catch {
      try { fallback(`${head} [the log could not be written]`); } catch { /* stderr itself is gone: there is nowhere left to say it */ }
    }
  };
}

export function botErrors(record: FailureLog): BotErrors {
  const report = (error: unknown, context: FailureContext) => {
    const ref = errorRef();
    record({ ...context, ref, error });
    return ref;
  };
  return {
    report,
    text: (error, context) => error instanceof HouseholdError ? error.message : internalErrorText(report(error, context)),
  };
}
