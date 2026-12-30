import { z } from "zod";
import { HouseholdError } from "./errors";
import { DIGEST, IMAGE_ARCHES, IMAGE_NAME, type ImageArch, type ImageLock, type PinnedImage } from "./image-lock";

/**
 * The scout image lock: the digests of a release's standard scout images, one per harness (`household-scout-<harness>`,
 * built `FROM` that release's `household-agent-<harness>` with the standard tools, `src/scout-image/`), as CI pushed
 * them (`.github/workflows/images.yml`, its `lock` job). A release embeds it (`app/release-scout-images.json`, written
 * by `scripts/build-release.ts`) and publishes it as `release-scout-images.json`, in `SHA256SUMS`.
 *
 * It is a file of its own, never part of the image lock (`core/image-lock.ts`): an older Household reads only
 * `release-images.json`, strictly, and would refuse an image it does not know, so that file keeps its format and this
 * one is never read by it. `scoutLock` is this file's own version: a reader refuses one it does not know. Each image
 * names its parent (the harness image it was built from) and, per arch, the parent's manifest it was built on, which
 * must be the one the release's image lock pins (`scoutLockProblem`); `builtAt` is when CI built it (its config's
 * `created`), what freshness is measured from, never pull time. The committed file is the placeholder (no images): a
 * checkout.
 */
export const SCOUT_LOCK_VERSION = 1;
/** The names of Household's standard scout images (`household-scout-<harness>`). */
export const SCOUT_IMAGE_NAME = /^household-scout-[a-z0-9][a-z0-9-]*$/;
/** The standard scout image of harness `harness`. */
export const scoutImageName = (harness: string) => `household-scout-${harness}`;
/** The harness image scout image `image` is built from: `household-scout-<h>` → `household-agent-<h>`. */
export const scoutParentName = (image: string) => image.replace(/^household-scout-/, "household-agent-");

/** An RFC 3339 time in UTC, as `Date.toISOString` writes it (fractions of a second optional). */
const BUILT_AT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?Z$/;

/**
 * Whether `text` is a real moment in UTC as `BUILT_AT` writes it: its date on the calendar (no February 31st), its
 * hours, minutes and seconds in range (no leap second), from the year 2000.
 */
export function isUtcTime(text: string): boolean {
  const parts = BUILT_AT.exec(text);
  if (!parts) return false;
  const [year, month, day, hour, minute, second] = parts.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const time = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return year >= 2000 && time.getUTCFullYear() === year && time.getUTCMonth() === month - 1 && time.getUTCDate() === day
    && time.getUTCHours() === hour && time.getUTCMinutes() === minute && time.getUTCSeconds() === second;
}

/** How far ahead of a clock a build time may be and still be believed: clocks of build machines differ a little. */
export const BUILT_AT_SKEW_MS = 10 * 60_000;
/** Why scout lock `lock`'s build times cannot be believed at `now` (one in the future beyond the skew), or undefined. */
export function futureBuildProblem(lock: ScoutImageLock, now: number): string | undefined {
  for (const [name, image] of Object.entries(lock.images)) {
    for (const arch of IMAGE_ARCHES) {
      if (Date.parse(image.platforms[arch].builtAt) > now + BUILT_AT_SKEW_MS) return `${name} for ${arch} says it was built at ${image.platforms[arch].builtAt}, in the future`;
    }
  }
  return undefined;
}

const digest = z.string().regex(DIGEST, "not a sha256 digest");
const builtAt = z.string().refine(isUtcTime, "not a UTC time on the calendar");
const platform = z.object({ manifest: digest, config: digest, parentManifest: digest, builtAt }).strict();
const scoutImage = z.object({ parent: z.string().regex(IMAGE_NAME), index: digest, platforms: z.object({ amd64: platform, arm64: platform }).strict() }).strict();
const scoutLock = z.object({
  scoutLock: z.literal(SCOUT_LOCK_VERSION),
  version: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
  registry: z.string().regex(/^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)+$/).optional(),
  /** The commit the images were built from (the release tag's). */
  revision: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  images: z.record(z.string().regex(SCOUT_IMAGE_NAME), scoutImage),
}).strict()
  .refine((lock) => Object.keys(lock.images).length === 0 || (lock.version !== undefined && lock.registry !== undefined && lock.revision !== undefined), "a lock with images names its release version, registry and commit")
  .refine((lock) => Object.entries(lock.images).every(([name, image]) => image.parent === scoutParentName(name)), "each scout image's parent is its harness's image");
export type ScoutImageLock = z.infer<typeof scoutLock>;

/** A scout lock read from JSON (embedded, or a release asset): refused unless it is exactly one, of a version this reader knows. */
export function parseScoutImageLock(value: unknown): ScoutImageLock {
  const parsed = scoutLock.safeParse(value);
  if (!parsed.success) throw new HouseholdError(`not a scout image lock: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "lock"}: ${issue.message}`).join("; ")}`);
  return parsed.data;
}

/** The placeholder a checkout carries: no scout images locked. */
export const isPlaceholderScoutLock = (lock: ScoutImageLock) => Object.keys(lock.images).length === 0;

/** `lock` as the file holds it: its version first, images sorted, two-space JSON, a final newline. */
export function formatScoutImageLock(lock: ScoutImageLock): string {
  const images = Object.fromEntries(Object.keys(lock.images).sort().map((name) => [name, lock.images[name]!]));
  return `${JSON.stringify({ scoutLock: lock.scoutLock, ...(lock.version ? { version: lock.version } : {}), ...(lock.registry ? { registry: lock.registry } : {}), ...(lock.revision ? { revision: lock.revision } : {}), images }, null, 2)}\n`;
}

/**
 * Why scout lock `scout` does not go with image lock `images` (the same release's), or undefined when it does: the
 * same release, registry and commit, and each scout image built, on each arch, on exactly the harness image `images`
 * pins. A scout image whose parent is not the locked harness image is no standard image of that release.
 */
export function scoutLockProblem(scout: ScoutImageLock, images: ImageLock): string | undefined {
  if (isPlaceholderScoutLock(scout)) return undefined;
  if (scout.version !== images.version) return `it is of release ${scout.version}, its image lock of ${images.version ?? "none"}`;
  if (scout.registry !== images.registry) return `it names registry ${scout.registry}, its image lock ${images.registry ?? "none"}`;
  if (scout.revision !== images.revision) return `it was built from ${scout.revision}, its image lock's images from ${images.revision ?? "nothing"}`;
  for (const [name, image] of Object.entries(scout.images)) {
    const parent = Object.hasOwn(images.images, image.parent) ? images.images[image.parent] : undefined;
    if (!parent) return `${name} is built on ${image.parent}, which its image lock does not pin`;
    for (const arch of IMAGE_ARCHES) {
      if (image.platforms[arch].parentManifest !== parent.platforms[arch].manifest) return `${name} for ${arch} is built on ${image.platforms[arch].parentManifest}, not the ${parent.platforms[arch].manifest} its image lock pins`;
    }
  }
  return undefined;
}

/** A pinned scout image: what to pull and what it must turn out to be, and what it was built on and when. */
export interface ScoutPin extends PinnedImage {
  /** `<registry>/<parent>@<parent manifest>`: the harness image it was built on (shown; checked against the image lock). */
  parent: string;
  /** When CI built it (RFC 3339, UTC). */
  builtAt: string;
}

/** The pinned scout image `image` for `arch` in `lock`; undefined when the lock has none. */
export function pinnedScoutImage(lock: ScoutImageLock, image: string, arch: ImageArch): ScoutPin | undefined {
  const locked = Object.hasOwn(lock.images, image) ? lock.images[image] : undefined;
  if (!locked || !lock.registry) return undefined;
  const { manifest, config, parentManifest, builtAt } = locked.platforms[arch];
  return { ref: `${lock.registry}/${image}@${manifest}`, manifest, config, index: locked.index, parent: `${lock.registry}/${locked.parent}@${parentManifest}`, builtAt };
}
