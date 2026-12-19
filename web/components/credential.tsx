import { credentialWords, type CredentialView } from "../../src/core/credentials";

const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** When a value was added and last replaced, in words («added 3 Dec 2026 · replaced 10 Dec 2026»); empty when not known. */
export function credentialDates(createdAt: number | null, updatedAt: number | null): string {
  return [createdAt === null ? undefined : `added ${day(createdAt)}`, updatedAt === null || updatedAt === createdAt ? undefined : `replaced ${day(updatedAt)}`].filter(Boolean).join(" · ");
}

/**
 * A stored value as the owner's screens show it: never the value (write-only), only what tells it apart, its last
 * four characters, its length and its fingerprint, to match against the owner's own copy.
 */
export function CredentialLine({ credential }: { credential: CredentialView }) {
  return (
    <span className="id" title={credential.fingerprint ? "Fingerprint: the start of the value's SHA-256, to match your own copy" : undefined}>
      {credentialWords(credential)}
    </span>
  );
}
