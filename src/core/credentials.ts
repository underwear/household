/**
 * A stored credential (a key, a secret, a bot token, an inbox's password or header) as the owner sees it once saved:
 * never its value, only what tells one value from another. Values are write-only: a form replaces one, nothing shows
 * it again; the owner keeps their own copy (a password manager) and matches it by its fingerprint.
 */
export interface CredentialView {
  /** Its last four characters; null for a value under `CREDENTIAL_SHORT` characters, or a password. */
  last4: string | null;
  /** Its length, roughly: one of `CREDENTIAL_LENGTHS`; null where even that is not shown (a token typed by hand). */
  length: string | null;
  /**
   * The first 8 hex digits of its SHA-256 (what `printf %s "$VALUE" | shasum -a 256` starts with); null for a value
   * under `CREDENTIAL_SHORT` characters or a password, which so few digits could still give away.
   */
  fingerprint: string | null;
}

/** Below this many characters, a value shows neither its last four nor a fingerprint: either would give too much of it away. */
export const CREDENTIAL_SHORT = 16;

/** The length buckets, shortest first, each with the length it starts at. */
export const CREDENTIAL_LENGTHS: readonly (readonly [string, number])[] = [["under 16", 0], ["16–31", 16], ["32–63", 32], ["64–127", 64], ["128 or more", 128]];

/** A value's length bucket («32–63»). */
export function credentialLength(length: number): string {
  return CREDENTIAL_LENGTHS.findLast(([, from]) => length >= from)![0];
}

/** A credential in one line: «…a1b2 · 32–63 characters · sha256 1a2b3c4d», «under 16 characters», or «set» when nothing more is shown. */
export function credentialWords(view: CredentialView): string {
  return [view.last4 === null ? undefined : `…${view.last4}`, view.length === null ? undefined : `${view.length} characters`, view.fingerprint === null ? undefined : `sha256 ${view.fingerprint}`].filter(Boolean).join(" · ") || "set";
}

/**
 * When a value was added and last replaced, in words («added 3 Dec 2026 · replaced 10 Dec 2026»), each date as `day`
 * writes it; empty when not known (saved before Household kept times).
 */
export function credentialDates(createdAt: number | null, updatedAt: number | null, day: (at: number) => string): string {
  return [createdAt === null ? undefined : `added ${day(createdAt)}`, updatedAt === null || updatedAt === createdAt ? undefined : `replaced ${day(updatedAt)}`].filter(Boolean).join(" · ");
}
