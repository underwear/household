import { existsSync } from "node:fs";
import { join } from "node:path";
import { imageArch, isPlaceholderLock, parseImageLock, type ImageLock } from "../core/image-lock";
import { futureBuildProblem, isPlaceholderScoutLock, parseScoutImageLock, pinnedScoutImage, scoutImageName, scoutLockProblem, type ScoutImageLock, type ScoutPin } from "../core/scout-image-lock";
import { runCommand } from "../infra/process";
import { COMPILED } from "../infra/release";
import { atRelease, builtLock, imageStatuses, LOCK_ASSET, releaseAssets, RELEASE_DOWNLOADS, type AssetLimits, type ImageStatus, type Run } from "./agent-images";
import type { HarnessImage } from "./harness-images";
import embeddedScoutLock from "./release-scout-images.json" with { type: "json" };
import { REPO_ROOT, VERSION } from "./version";

/*
 * The standard scout images (scouts v2, P1.0): one per harness, `household-scout-<harness>`, built FROM that release's
 * harness image with the standard tools (`src/scout-image/`), pinned by the release's scout lock
 * (`core/scout-image-lock.ts`), a file of its own beside the image lock. Listed read-only (`house images`, `house
 * doctor`): nothing runs on them yet, scouts start on them in a later release.
 */

/** The release asset holding the scout lock, listed in the release's SHA256SUMS. */
export const SCOUT_LOCK_ASSET = "release-scout-images.json";

/** The scout lock this Household was built with: a release's, or the committed placeholder (a checkout). Throws for one that is not a scout lock. */
export const builtScoutLock = (): ScoutImageLock => parseScoutImageLock(embeddedScoutLock);

/** The scout image's build context in a checkout (none in a release: its scout images come from its lock alone). */
export const scoutImageContext = (root = REPO_ROOT, compiled = COMPILED): string | undefined => (compiled ? undefined : join(root, "src", "scout-image"));

/** A scout image as `house images` lists it: its harness (as shown), its name, its context and its parent's. */
export interface ScoutImage { harness: string; image: string; context?: string; parentContext?: string }

/** The standard scout image of every harness image (`harnessImages`): one each, in the same order. */
export function scoutImages(harnesses: readonly HarnessImage[], context = scoutImageContext()): ScoutImage[] {
  return harnesses.map((each) => ({
    harness: each.harness, image: scoutImageName(each.image.replace(/^household-agent-/, "")),
    ...(context === undefined ? {} : { context }), ...(each.context === undefined ? {} : { parentContext: each.context }),
  }));
}

/** Where a scout image comes from: pinned by the scout lock, built here (a checkout), or not obtainable (why, in words). */
export type ScoutImageSource =
  | { kind: "pinned"; pin: ScoutPin; buildable?: true }
  | { kind: "build" }
  | { kind: "unavailable"; reason: string };

export interface ScoutSourceOptions {
  /** A compiled Household (a release): only its embedded locks count. */
  compiled?: boolean;
  /** The embedded scout lock (`builtScoutLock()` unless a test says). */
  scoutLock?: () => ScoutImageLock;
  /** The embedded image lock (`builtLock()` unless a test says): the scout images' parents must be its. */
  lock?: () => ImageLock;
  root?: string;
  version?: string;
  arch?: string;
  run?: Run;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  /** The clock a published lock's build times are judged by (`Date.now` unless a test says). */
  now?: () => number;
}

/**
 * Where each scout image comes from (`image`, its context `contextDir`, its harness image's `parentContext`), as
 * `imageSources` decides for harness images:
 * - A compiled Household: its embedded scout lock's digest for this arch, when that lock is its release's and goes with
 *   its image lock (`scoutLockProblem`); else unavailable. It never builds and never pulls a tag.
 * - A checkout with `HOUSEHOLD_BUILD_IMAGES=1`, or whose scout folder or harness image folder is not the release
 *   tag's: built here (on the harness image built here).
 * - A checkout at a clean release tag: pinned by the scout lock published with that release, checked against
 *   SHA256SUMS and against the image lock published with it; built here when they cannot be had.
 */
export function scoutImageSources(options: ScoutSourceOptions = {}): (image: string, contextDir?: string, parentContext?: string) => Promise<ScoutImageSource> {
  const { compiled = COMPILED, scoutLock = builtScoutLock, lock = builtLock, root = REPO_ROOT, version = VERSION, arch = process.arch, run = runCommand, env = process.env, fetchImpl = fetch, now = Date.now } = options;
  let published: Promise<ScoutImageLock | undefined> | undefined;
  return async (image, contextDir, parentContext) => {
    const oci = imageArch(arch);
    if (compiled) {
      let embedded: ScoutImageLock;
      try { embedded = scoutLock(); } catch (error) { return { kind: "unavailable", reason: `this Household's scout image lock cannot be read (${(error as Error).message}): reinstall the release` }; }
      if (isPlaceholderScoutLock(embedded)) return { kind: "unavailable", reason: "this Household was compiled without its scout image lock, so scouts have no standard image: install a release (install.sh) or run it from a checkout" };
      if (embedded.version !== version) return { kind: "unavailable", reason: `this Household's scout image lock is of release ${embedded.version}, not ${version}: reinstall the release` };
      const problem = scoutLockProblem(embedded, lock());
      if (problem) return { kind: "unavailable", reason: `this Household's scout image lock does not go with its harness images (${problem}): reinstall the release` };
      const pin = oci ? pinnedScoutImage(embedded, image, oci) : undefined;
      return pin ? { kind: "pinned", pin } : { kind: "unavailable", reason: `release v${version} has no standard scout image ${image} for ${oci ?? arch}` };
    }
    // A checkout builds it on its harness's image, or checks both folders against the release tag: with either unknown, neither can be done.
    if (contextDir === undefined || parentContext === undefined) return { kind: "unavailable", reason: `no image context: Household doesn't know where the folder of ${image} or of its harness's image is` };
    // A folder missing from this checkout (a sparse one, a deleted one): nothing to build or check, said as such.
    for (const folder of [contextDir, parentContext]) if (!existsSync(folder)) return { kind: "unavailable", reason: `its folder ${folder} is missing from this checkout` };
    if (env.HOUSEHOLD_BUILD_IMAGES === "1" || !oci) return { kind: "build" };
    try {
      for (const folder of [contextDir, parentContext]) if (!(await atRelease(folder, { root, version, run }))) return { kind: "build" };
    } catch (error) { return { kind: "unavailable", reason: `its folder could not be checked against the release (${(error as Error).message})` }; }
    published ??= publishedScoutLock(version, env.HOUSEHOLD_DOWNLOADS || RELEASE_DOWNLOADS, fetchImpl);
    const lockOf = await published;
    // A build time CI would refuse (in the future beyond the skew): said, not silently built around.
    const future = lockOf && futureBuildProblem(lockOf, now());
    if (future) return { kind: "unavailable", reason: `release v${version}'s published scout image lock cannot be believed: ${future}` };
    const pin = lockOf ? pinnedScoutImage(lockOf, image, oci) : undefined;
    return pin ? { kind: "pinned", pin, buildable: true } : { kind: "build" };
  };
}

/**
 * The scout lock published with release `version` (`<downloads>/v<version>/release-scout-images.json`), when it and
 * the release's image lock download, match their lines in its SHA256SUMS, are that release's, and go together
 * (`scoutLockProblem`); undefined otherwise (a release before scout images has none).
 */
export async function publishedScoutLock(version: string, downloads: string, fetchImpl: typeof fetch = fetch, limits: AssetLimits = {}): Promise<ScoutImageLock | undefined> {
  const [scoutBytes, lockBytes] = (await releaseAssets(version, downloads, [SCOUT_LOCK_ASSET, LOCK_ASSET], fetchImpl, limits)) ?? [];
  if (!scoutBytes || !lockBytes) return undefined;
  try {
    const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    const scout = parseScoutImageLock(decode(scoutBytes)), images = parseImageLock(decode(lockBytes));
    if (scout.version !== version || isPlaceholderScoutLock(scout) || isPlaceholderLock(images) || scoutLockProblem(scout, images)) return undefined;
    return scout;
  } catch { return undefined; }
}

const short = (digest: string) => `${digest.slice(0, 19)}…`;

/** One scout image in words: whether it is fine (`ok`) and what to know. */
export function scoutImageStatusLine({ harness, source, state }: ImageStatus<ScoutImageSource>): { ok: boolean; text: string } {
  const what = `standard scout image of ${harness}`;
  if (source.kind === "unavailable") return { ok: false, text: `${what}: ${source.reason}` };
  if (source.kind === "build") return { ok: true, text: `${what}: from its folder in this development checkout (listed only: scouts do not use it yet)` };
  const pinned = `${what}: pinned ${short(source.pin.manifest)}, built ${source.pin.builtAt.slice(0, 10)} on ${short(source.pin.parent.slice(source.pin.parent.indexOf("@") + 1))}`;
  if (state === "verified") return { ok: true, text: `${pinned}, downloaded and verified` };
  if (state === "absent") return { ok: true, text: `${pinned}, not downloaded (listed only: scouts do not use it yet)` };
  if (state === "unreadable") return { ok: false, text: `${pinned}: microsandbox's description of it was not understood, so it cannot be verified (is microsandbox the pinned version?)` };
  if (state === "mismatch") return { ok: false, text: `${pinned}: what microsandbox holds is not the image this release was built with; it is refused` };
  return { ok: true, text: `${pinned}, not checked: microsandbox could not be asked` };
}

/**
 * Each harness's standard scout image (`scoutImages`) with where it comes from (`sources`) and, when pinned, what
 * microsandbox holds of it (`inspect`): `house images` and `house doctor`, read-only. One whose source cannot be told
 * is unavailable, with why, and never stops the others or the harness images.
 */
export async function scoutImageStatuses(scouts: readonly ScoutImage[], sources: (image: string, contextDir?: string, parentContext?: string) => Promise<ScoutImageSource>, inspect: (ref: string) => Promise<{ ok: boolean; stdout: string }>): Promise<ImageStatus<ScoutImageSource>[]> {
  const parents = new Map(scouts.map((each) => [each.image, each.parentContext]));
  const safely = async (image: string, context?: string): Promise<ScoutImageSource> => {
    try { return await sources(image, context, parents.get(image)); } catch (error) { return { kind: "unavailable", reason: `where it comes from could not be told (${(error as Error).message})` }; }
  };
  return imageStatuses(scouts, safely, inspect);
}
