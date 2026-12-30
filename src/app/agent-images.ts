import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { imageArch, isPlaceholderLock, parseImageLock, pinnedImage, type ImageLock, type ImageSource } from "../core/image-lock";
import { runCommand } from "../infra/process";
import { pinState, type PinState } from "../infra/microsandbox-runtime";
import { COMPILED } from "../infra/release";
import embeddedLock from "./release-images.json" with { type: "json" };
import { REPO_ROOT, VERSION } from "./version";

/** Where releases publish the agents' images (`.github/workflows/images.yml`). */
export const IMAGE_REGISTRY = "ghcr.io/underwear";
/** Where releases publish their files: `<downloads>/<tag>/<file>` (install.sh, `house update`). */
export const RELEASE_DOWNLOADS = "https://github.com/underwear/household/releases/download";
/** The release asset holding the image lock, listed in the release's SHA256SUMS. */
export const LOCK_ASSET = "release-images.json";

/** The image lock this Household was built with: a release's, or the committed placeholder (a checkout). */
export const builtLock = (): ImageLock => parseImageLock(embeddedLock);

export type Run = (command: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

export interface ImageSourceOptions {
  /** A compiled Household (a release): only its embedded lock counts. */
  compiled?: boolean;
  /** The embedded lock (`builtLock()` unless a test says). */
  lock?: () => ImageLock;
  root?: string;
  version?: string;
  /** `process.arch` unless a test says. */
  arch?: string;
  run?: Run;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}

/** How long a checkout waits for its release's published lock before it builds instead. */
export const LOCK_FETCH_MS = 15_000;
/** The most of a published lock (or its SHA256SUMS) read: a lock is a few KB. */
export const LOCK_MAX_BYTES = 64 * 1024;

/**
 * Where each agent image comes from, asked per image (`tag`, its build context `contextDir`). The release lock a
 * checkout fetches is asked for once per resolver.
 * - A compiled Household: the embedded lock's digest for this arch, or unavailable (it never builds: its contexts are
 *   not in the binary; and it never pulls a tag).
 * - A checkout with `HOUSEHOLD_BUILD_IMAGES=1`, or whose context is not the release tag's (another commit, local
 *   changes, new files, no such tag): built here.
 * - A checkout at a clean release tag (or sources outside a git checkout): pinned by the lock published with that
 *   release (its `SHA256SUMS` checked), building here if the pull fails; built here when that lock cannot be had.
 */
export function imageSources(options: ImageSourceOptions = {}): (tag: string, contextDir?: string) => Promise<ImageSource> {
  const { compiled = COMPILED, lock = builtLock, root = REPO_ROOT, version = VERSION, arch = process.arch, run = runCommand, env = process.env, fetchImpl = fetch } = options;
  let published: Promise<ImageLock | undefined> | undefined;
  return async (tag, contextDir) => {
    const oci = imageArch(arch);
    if (compiled) {
      const embedded = lock();
      if (isPlaceholderLock(embedded)) return { kind: "unavailable", reason: "this Household was compiled without its image lock, so it has no verified image to run bots on: install a release (install.sh) or run it from a checkout" };
      if (embedded.version !== version) return { kind: "unavailable", reason: `this Household's image lock is of release ${embedded.version}, not ${version}: reinstall the release` };
      const pin = oci ? pinnedImage(embedded, tag, oci) : undefined;
      return pin ? { kind: "pinned", pin } : { kind: "unavailable", reason: `release v${version} has no pinned ${tag} image for ${oci ?? arch}` };
    }
    // A checkout builds from the context, or checks it against the release tag: with none, neither can be done.
    if (contextDir === undefined) return { kind: "unavailable", reason: `no image context: Household doesn't know where the folder of ${tag} is, so it can't build or check it here` };
    if (env.HOUSEHOLD_BUILD_IMAGES === "1" || !oci || !(await atRelease(contextDir, { root, version, run }))) return { kind: "build" };
    published ??= publishedLock(version, env.HOUSEHOLD_DOWNLOADS || RELEASE_DOWNLOADS, fetchImpl);
    const lockOf = await published;
    const pin = lockOf ? pinnedImage(lockOf, tag, oci) : undefined;
    return pin ? { kind: "pinned", pin, buildable: true } : { kind: "build" };
  };
}

/**
 * Whether `contextDir` is the release's: outside a git checkout, yes; in one, only when the release tag exists and the
 * context has no change from it (committed or not) and no new files.
 */
export async function atRelease(contextDir: string, { root, version, run }: { root: string; version: string; run: Run }): Promise<boolean> {
  const top = await run(["git", "-C", root, "rev-parse", "--show-toplevel"]);
  if (!top.ok || realpathSync(top.stdout.trim()) !== realpathSync(root)) return true;
  const release = `refs/tags/v${version}`;
  const context = relative(realpathSync(root), realpathSync(contextDir)) || ".";
  if (!(await run(["git", "-C", root, "rev-parse", "--verify", "--quiet", `${release}^{commit}`])).ok) return false;
  if (!(await run(["git", "-C", root, "diff", "--quiet", release, "--", context])).ok) return false;
  const untracked = await run(["git", "-C", root, "ls-files", "--others", "--exclude-standard", "--", context]);
  return untracked.ok && untracked.stdout.trim() === "";
}

/**
 * The image lock published with release `version` (`<downloads>/v<version>/release-images.json`), when it downloads,
 * matches its line in the release's SHA256SUMS, and is that release's; undefined otherwise (an older release has none).
 * Each file is given `timeoutMs` (body included) and read up to `maxBytes`: a slow or endless answer is no lock.
 */
export async function publishedLock(version: string, downloads: string, fetchImpl: typeof fetch = fetch, limits: AssetLimits = {}): Promise<ImageLock | undefined> {
  const [bytes] = (await releaseAssets(version, downloads, [LOCK_ASSET], fetchImpl, limits)) ?? [];
  if (!bytes) return undefined;
  try {
    const lock = parseImageLock(JSON.parse(new TextDecoder().decode(bytes)));
    return lock.version === version && !isPlaceholderLock(lock) ? lock : undefined;
  } catch { return undefined; }
}

/** How long each file of a release is waited for, and the most of it read. */
export interface AssetLimits { timeoutMs?: number; maxBytes?: number }

/**
 * Files `files` of release `version` (`<downloads>/v<version>/<file>`), each matching its line in the release's
 * SHA256SUMS (fetched alongside, once); undefined when any of them does not download, is empty or does not match.
 * Each file is given `timeoutMs` (body included) and read up to `maxBytes`.
 */
export async function releaseAssets(version: string, downloads: string, files: readonly string[], fetchImpl: typeof fetch = fetch, { timeoutMs = LOCK_FETCH_MS, maxBytes = LOCK_MAX_BYTES }: AssetLimits = {}): Promise<Uint8Array[] | undefined> {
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
  const [sums, ...got] = await Promise.all([get("SHA256SUMS"), ...files.map(get)]);
  if (!sums) return undefined;
  const lines = new TextDecoder().decode(sums).split("\n").map((line) => line.trim().split(/\s+\*?/));
  const out: Uint8Array[] = [];
  for (const [at, file] of files.entries()) {
    const bytes = got[at];
    const expected = lines.find((parts) => parts[1] === file)?.[0];
    if (!bytes?.length || !expected || new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== expected) return undefined;
    out.push(bytes);
  }
  return out;
}

/** What `house doctor` and `house images` say of one harness's image. */
export interface ImageStatus<S extends ImageSource = ImageSource> {
  harness: string;
  source: S;
  /** A pinned image, as msb holds it (`pinState`); `unknown` when msb could not be asked. */
  state?: PinState | "unknown";
}

/** Each harness's image source and, when pinned, what msb holds of it (`inspect`: `msb image inspect <ref> --format json`). */
export async function imageStatuses<S extends ImageSource>(harnesses: readonly { harness: string; image: string; context?: string }[], images: (tag: string, contextDir?: string) => Promise<S>, inspect: (ref: string) => Promise<{ ok: boolean; stdout: string }>): Promise<ImageStatus<S>[]> {
  const out: ImageStatus<S>[] = [];
  for (const { harness, image, context } of harnesses) {
    const source = await images(image, context);
    if (source.kind !== "pinned") { out.push({ harness, source }); continue; }
    const answer = await inspect(source.pin.ref).catch(() => undefined);
    out.push({ harness, source, state: answer ? pinState(answer, source.pin) : "unknown" });
  }
  return out;
}

const short = (digest: string) => `${digest.slice(0, 19)}…`;

/** One harness's image in words: whether it is fine (`ok`) and what to know. */
export function imageStatusLine({ harness, source, state }: ImageStatus): { ok: boolean; text: string } {
  if (source.kind === "unavailable") return { ok: false, text: `image of ${harness}: ${source.reason}` };
  if (source.kind === "build") return { ok: true, text: `image of ${harness}: built here from its context (this is a development checkout)` };
  const pinned = `image of ${harness}: pinned ${short(source.pin.manifest)}`;
  if (state === "verified") return { ok: true, text: `${pinned}, downloaded and verified` };
  if (state === "absent") return { ok: true, text: `${pinned}, not downloaded yet: downloaded and verified when a bot first starts on it (or now: \`house images pull\`)` };
  if (state === "unreadable") return { ok: false, text: `${pinned}: microsandbox's description of it was not understood, so it cannot be verified (is microsandbox the pinned version?)` };
  if (state === "mismatch") return { ok: false, text: `${pinned}: what microsandbox holds is not the image this release was built with; it is refused (\`house images pull\` downloads the right one)` };
  return { ok: true, text: `${pinned}, not checked: microsandbox could not be asked` };
}
