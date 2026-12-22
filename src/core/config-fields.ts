import { z } from "zod";

/** The longest token, key or secret value the config holds: as long as a `/secret` in the chat may be (long JWTs and signed tokens). */
export const CREDENTIAL_MAX = 4096;

/** A token or key as the config holds it: printable ASCII, no spaces (it goes into a URL or a header as it is), trimmed. `what` names it in what is wrong. */
export const credentialSchema = (what: string) => z.string().trim().min(1, `${what} is empty`).max(CREDENTIAL_MAX, `${what} is longer than ${CREDENTIAL_MAX} characters`).regex(/^[\x21-\x7e]+$/, `${what} is printable ASCII without spaces`);

/** What a number too large for YAML to keep exactly (past 2^53) is told: quote it. */
export const TOO_LARGE = "too large for a YAML number: quote it";
