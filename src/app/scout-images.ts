import { existsSync } from "node:fs";
import { join } from "node:path";
import { imageArch, isPlaceholderLock, parseImageLock, type ImageLock, type PreparedImage } from "../core/image-lock";
import { HouseholdError } from "../core/errors";
import type { ScoutImage as FrozenScoutImage } from "../core/scouts";
import { futureBuildProblem, isPlaceholderScoutLock, parseScoutImageLock, pinnedScoutImage, scoutImageName, scoutLockProblem, type ScoutImageLock, type ScoutPin } from "../core/scout-image-lock";
import { runCommand } from "../infra/process";
import { COMPILED } from "../infra/release";
import { atRelease, builtLock, imageStatuses, LOCK_ASSET, releaseAssets, RELEASE_DOWNLOADS, type AssetLimits, type ImageStatus, type Run } from "./agent-images";
import type { HarnessImage } from "./harness-images";
import embeddedScoutLock from "./release-scout-images.json" with { type: "json" };
import { REPO_ROOT, VERSION } from "./version";

/*
 * The standard scout images (scouts v2): one per harness, `household-scout-<harness>`, built FROM that release's harness
 * image with the standard tools (`src/scout-image/`), pinned by the release's scout lock (`core/scout-image-lock.ts`), a
 * file of its own beside the image lock. Every scout boots its harness's (P1.3), made ready off the reload queue
 * (`ScoutImageReadiness`); `house images` and `house doctor` list them, and `house images pull` downloads them.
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
export function scoutImageStatusLine({ harness, source, state }: ImageStatus<ScoutImageSource>): { ok: boolean; text: string; warning?: true } {
  const what = `standard scout image of ${harness}`;
  if (source.kind === "unavailable") return { ok: false, text: `${what}: ${source.reason}` };
  // A checkout's: nothing to download or verify, and whether it can be built is Docker's to say when it is: a line to
  // know, never a tick (`house images pull` does not build it).
  if (source.kind === "build") return { ok: true, warning: true, text: `${what}: not pinned in this development checkout, so it is built here with Docker on first use (or ahead of a run while some workspace has scouts on); until then it is not ready, and \`house images pull\` does not build it` };
  const pinned = `${what}: pinned ${short(source.pin.manifest)}, built ${source.pin.builtAt.slice(0, 10)} on ${short(source.pin.parent.slice(source.pin.parent.indexOf("@") + 1))}`;
  if (state === "verified") return { ok: true, text: `${pinned}, downloaded and verified` };
  if (state === "absent") return { ok: true, text: `${pinned}, not downloaded yet: downloaded and verified ahead of a run while some workspace has scouts on, or when a scout needs it (or now: \`house images pull\`)` };
  if (state === "unreadable") return { ok: false, text: `${pinned}: microsandbox's description of it was not understood, so it cannot be verified (is microsandbox the pinned version?)` };
  if (state === "mismatch") return { ok: false, text: `${pinned}: what microsandbox holds is not the image this release was built with; it is refused (\`house images pull\` downloads the right one)` };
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

/**
 * Which image a scout run waits for: its harness's standard scout image as its card froze it, by release and digest (or
 * as built here). Two runs share one preparation only when this is the same, whatever their harness's name says.
 */
export const scoutImageKey = (harness: string, image: FrozenScoutImage): string => `${scoutImageName(harness)}@${image.release}@${image.digest ?? image.built ?? "unknown"}`;

/**
 * Standard scout images being made ready, off the reload queue, keyed by the frozen image identity (`scoutImageKey`):
 * runs waiting for the same image share one preparation, each waiting on its own signal. One that leaves (its run ended)
 * stops only its own wait; the preparation (a download) is cancelled once the last waiter left. Nothing is kept once it
 * settles: each run checks what it got, and its VM is made from that alone. `stop` cancels everything and waits for it
 * to end (a stop drains). A prefetch (`prefetch`) waits as one more waiter, until the stop.
 */
export class ScoutImageReadiness {
  private readonly entries = new Map<string, { promise: Promise<PreparedImage>; control: AbortController; waiters: number }>();
  /** Every preparation started and not settled yet, a cancelled one too: what `stop` waits for. */
  private readonly running = new Set<Promise<unknown>>();
  /** Ends every prefetch's wait at the stop. */
  private readonly lifetime = new AbortController();
  private stopped = false;

  /** `key`'s image ready, made by `make` (on the preparation's own signal) unless a preparation of it runs already. */
  ready(key: string, make: (signal: AbortSignal) => Promise<PreparedImage>, signal: AbortSignal): Promise<PreparedImage> {
    if (this.stopped) return Promise.reject(new HouseholdError("Household is stopping"));
    if (signal.aborted) return Promise.reject(new HouseholdError("no longer waited for"));
    let entry = this.entries.get(key);
    if (!entry) {
      const control = new AbortController();
      const made = entry = { promise: Promise.resolve().then(() => make(control.signal)), control, waiters: 0 };
      const settled = made.promise.then(() => undefined, () => undefined).finally(() => {
        this.running.delete(settled);
        if (this.entries.get(key) === made) this.entries.delete(key);
      });
      this.running.add(settled);
      this.entries.set(key, made);
    }
    const shared = entry;
    shared.waiters++;
    return new Promise<PreparedImage>((resolve, reject) => {
      let done = false;
      const leave = () => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", left);
        shared.waiters--;
      };
      const left = () => {
        leave();
        reject(new HouseholdError("no longer waited for"));
        // The last one gone while it runs: its download stops, and the next run starts a fresh one.
        if (shared.waiters === 0 && this.entries.get(key) === shared) {
          this.entries.delete(key);
          shared.control.abort();
        }
      };
      signal.addEventListener("abort", left, { once: true });
      shared.promise.then((image) => { if (!done) { leave(); resolve(image); } }, (error: unknown) => { if (!done) { leave(); reject(error); } });
    });
  }

  /** `key`'s image made ready ahead of any run (a workspace whose scouts are on): its failure is only logged by `failed`. */
  prefetch(key: string, make: (signal: AbortSignal) => Promise<PreparedImage>, failed: (error: unknown) => void = () => {}): void {
    if (this.stopped || this.entries.has(key)) return;
    void this.ready(key, make, this.lifetime.signal).catch((error: unknown) => { if (!this.lifetime.signal.aborted) failed(error); });
  }

  /** How many runs (and prefetches) wait for `key` now; 0 when nothing prepares it. */
  waiting(key: string): number { return this.entries.get(key)?.waiters ?? 0; }

  /** Everything cancelled (no new preparation starts), and resolved once every preparation under way has ended. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.lifetime.abort();
    for (const entry of this.entries.values()) entry.control.abort();
    this.entries.clear();
    await Promise.all([...this.running]);
  }
}
