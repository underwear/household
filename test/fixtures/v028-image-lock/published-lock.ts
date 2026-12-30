// Frozen: the release reader of v0.28 (main 24936908) as it was before scout images: how an older Household, or a
// checkout at an older tag, reads a release's published image lock. Kept as it was, so a test shows that the scout
// lock published beside it changes nothing for it (test/app/scout-images.test.ts). Never edit it.
import { isPlaceholderLock, parseImageLock, type ImageLock } from "./image-lock";

export const LOCK_ASSET = "release-images.json";
export const LOCK_FETCH_MS = 15_000;
export const LOCK_MAX_BYTES = 64 * 1024;

export async function publishedLock(version: string, downloads: string, fetchImpl: typeof fetch = fetch, { timeoutMs = LOCK_FETCH_MS, maxBytes = LOCK_MAX_BYTES } = {}): Promise<ImageLock | undefined> {
  const read = async (file: string, signal: AbortSignal): Promise<Uint8Array | undefined> => {
    try {
      const response = await fetchImpl(`${downloads}/v${version}/${file}`, { signal });
      if (!response.ok || !response.body) return undefined;
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > maxBytes) return undefined;
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } catch { return undefined; }
  };
  // The deadline holds whatever the answer does (a body that stalls included).
  const get = (file: string) => {
    const signal = AbortSignal.timeout(timeoutMs);
    const expired = new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
    return Promise.race([read(file, signal), expired]);
  };
  const [bytes, sums] = await Promise.all([get(LOCK_ASSET), get("SHA256SUMS")]);
  if (!bytes?.length || !sums) return undefined;
  const expected = new TextDecoder().decode(sums).split("\n").map((line) => line.trim().split(/\s+\*?/)).find((parts) => parts[1] === LOCK_ASSET)?.[0];
  if (!expected || new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== expected) return undefined;
  try {
    const lock = parseImageLock(JSON.parse(new TextDecoder().decode(bytes)));
    return lock.version === version && !isPlaceholderLock(lock) ? lock : undefined;
  } catch { return undefined; }
}
