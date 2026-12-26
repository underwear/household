import { createPrivateKey, sign, type KeyObject } from "node:crypto";

/*
 * A GitHub App's private key and the JWTs signed with it (GitHub's "authenticating as a GitHub App"): RS256, issued 60
 * seconds in the past (clocks drift), good for 9 minutes (GitHub takes at most 10). The key itself never leaves this
 * computer: only a JWT's signature made with it goes to GitHub. Nothing here quotes a key, in a refusal or anywhere.
 */

/** How far back a JWT's `iat` is set, and how long after now it expires (seconds). */
export const JWT_BACKDATE_S = 60;
export const JWT_LIFETIME_S = 9 * 60;
/** The smallest RSA key GitHub's own keys are (bits): a smaller one is refused. */
export const KEY_MIN_BITS = 2048;
/** The longest key text taken (an RSA key of 8192 bits is under 7 KiB as PEM). */
export const KEY_MAX_CHARS = 8192;

/** The key's text as it is kept: its line breaks made `\n`, the spaces around it gone. */
export const keyText = (pem: string): string => pem.replace(/\r\n?/g, "\n").trim();

/** Why `pem` can't be an App's private key (a PEM RSA private key, unencrypted, of at least 2048 bits), or undefined. Never quotes it. */
export function privateKeyProblem(pem: unknown): string | undefined {
  if (typeof pem !== "string" || !pem.trim()) return "the private key is missing";
  const text = keyText(pem);
  if (text.length > KEY_MAX_CHARS) return "the private key is longer than any GitHub App key";
  if (!/^-----BEGIN (RSA )?PRIVATE KEY-----\n[\s\S]+\n-----END (RSA )?PRIVATE KEY-----$/.test(text)) return "the private key is not the .pem file GitHub gave (-----BEGIN RSA PRIVATE KEY----- … -----END RSA PRIVATE KEY-----)";
  let key: KeyObject;
  try { key = createPrivateKey({ key: text, format: "pem" }); } catch { return "the private key can't be read: it is damaged, or protected by a passphrase"; }
  if (key.asymmetricKeyType !== "rsa") return "the private key is not an RSA key, as a GitHub App's is";
  if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < KEY_MIN_BITS) return `the private key is shorter than ${KEY_MIN_BITS} bits`;
  return undefined;
}

/**
 * The parts of `pem` a log could show apart from the whole (redacted each in its own slot): every line of its body, and
 * its body as one line. A line break written as `\n` in a quoted string, or a key pasted on one line, is still found.
 */
export function keyParts(pem: string): string[] {
  const lines = keyText(pem).split("\n").filter((line) => !line.startsWith("-----")).map((line) => line.trim()).filter((line) => line.length >= 8);
  return [...new Set([...lines, lines.join("")])];
}

const base64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** A JWT of App `appId` signed with `pem` at `nowMs`, and when it expires (ms since the epoch). */
export function appJwt(appId: string, pem: string, nowMs: number): { jwt: string; expiresAt: number } {
  const now = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iat: now - JWT_BACKDATE_S, exp: now + JWT_LIFETIME_S, iss: appId }));
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), createPrivateKey({ key: keyText(pem), format: "pem" }));
  return { jwt: `${header}.${payload}.${base64url(signature)}`, expiresAt: (now + JWT_LIFETIME_S) * 1000 };
}
