import { HouseholdError, OwnerError } from "../core/errors";
import { secretsRedactor } from "../core/redact";
import { errorRef } from "./mcp-server";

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
 * What the log keeps of an error whose words cannot be redacted (`why`: what made that impossible): its kind (its
 * class's name, a fixed word) and why, never its words. `why` is said only when it is a `HouseholdError`, whose
 * message is written for the owner; any other's could quote what it failed on.
 */
export function withheldDetails(error: unknown, why: unknown): string {
  return `[${errorKind(error) ?? "an error"}; details withheld: ${why instanceof HouseholdError ? why.message : "they could not be redacted"}]`;
}

/**
 * An error's kind as a log may name it without redacting it: its class's name when that is an error class's usual
 * name (no digits, so no token can pass for one), else nothing. Never throws.
 */
export function errorKind(error: unknown): string | undefined {
  try {
    // Read once: a getter may answer differently each time.
    const name: unknown = error instanceof Error ? error.name : undefined;
    if (typeof name === "string" && /^(?:[A-Z][A-Za-z]{0,30})?Error$/.test(name)) return name;
  } catch { /* a name that cannot be read: no kind */ }
  return undefined;
}

/** Where an owner-facing failure is logged, and every stored credential to mask in it first. */
export interface FailureSink {
  log(line: string): void;
  secrets(): Iterable<string>;
  /** What else takes a line's text out once its secrets have been (a cached redactor of values kept apart: the plugins' marks). */
  redact?(text: string): string;
}

/**
 * What the owner's clients (the admin, the CLI over the control socket) read of a failure: a `HouseholdError`'s or
 * an `OwnerError`'s message, which is written for them; of any other error nothing but a ref, with the error itself
 * logged under that ref, every stored credential and credential shape masked (its text may quote what it handled:
 * a token in a URL, a value). One path for every router, so no answer carries raw exception text.
 */
export function failureAnswer(error: unknown, what: string, sink?: FailureSink): string {
  if (error instanceof HouseholdError || error instanceof OwnerError) return error.message;
  const ref = errorRef();
  // The whole line is masked, `what` too: a request's path may carry a credential (an inbox's name, a key's).
  // The ref goes in after, never through the redactor, so it always matches what the caller was told.
  let line: string;
  try {
    const known = secretsRedactor(sink?.secrets() ?? []);
    const redact = sink?.redact ? (text: string) => sink.redact!(known(text)) : known;
    const [head, details] = [redact(what), redact(describeError(error))];
    line = `${head} failed (ref ${ref}): ${details}`;
  }
  catch { line = `request failed (ref ${ref}): [details withheld: they could not be redacted]`; }
  try { sink?.log(line); } catch { /* the log is gone too: the ref still tells the owner something failed */ }
  return `internal error (ref ${ref}): see Household's log`;
}
