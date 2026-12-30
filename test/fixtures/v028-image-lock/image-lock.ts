// Frozen: src/core/image-lock.ts of v0.28 (main 24936908), the strict image lock reader an older Household has. Never edit it.
import { z } from "zod";
import { HouseholdError } from "../../../src/core/errors";

/**
 * The image lock: the digests of a release's harness images, as CI pushed them (`.github/workflows/images.yml`, its
 * `lock` job). A release embeds it (`app/release-images.json`, written by `scripts/build-release.ts`); a compiled
 * Household pulls `<registry>/<image>@<manifest digest>` for its arch and nothing else, and checks what it got against
 * the manifest and config digests here. The committed file is the placeholder (no images): a checkout.
 */
export const DIGEST = /^sha256:[a-f0-9]{64}$/;
/** The image architectures CI builds, by their OCI names. */
export const IMAGE_ARCHES = ["amd64", "arm64"] as const;
export type ImageArch = (typeof IMAGE_ARCHES)[number];
/** The names of Household's harness images (`household-agent-<harness>`). */
export const IMAGE_NAME = /^household-agent-[a-z0-9][a-z0-9-]*$/;

const digest = z.string().regex(DIGEST, "not a sha256 digest");
const platform = z.object({ manifest: digest, config: digest }).strict();
const lockedImage = z.object({ index: digest, platforms: z.object({ amd64: platform, arm64: platform }).strict() }).strict();
const imageLock = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
  registry: z.string().regex(/^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)+$/).optional(),
  /** The commit the images were built from (the release tag's). */
  revision: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  images: z.record(z.string().regex(IMAGE_NAME), lockedImage),
}).strict().refine((lock) => Object.keys(lock.images).length === 0 || (lock.version !== undefined && lock.registry !== undefined && lock.revision !== undefined), "a lock with images names its release version, registry and commit");
export type ImageLock = z.infer<typeof imageLock>;

/** A lock read from JSON (embedded, or a release asset): refused unless it is exactly a lock. */
export function parseImageLock(value: unknown): ImageLock {
  const parsed = imageLock.safeParse(value);
  if (!parsed.success) throw new HouseholdError(`not an image lock: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "lock"}: ${issue.message}`).join("; ")}`);
  return parsed.data;
}

/** The placeholder a checkout carries: no images locked. */
export const isPlaceholderLock = (lock: ImageLock) => Object.keys(lock.images).length === 0;

/** The OCI architecture of a Node/Bun `process.arch`, when CI builds images for it. */
export function imageArch(arch: string): ImageArch | undefined {
  return arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : undefined;
}

/** One image to run, named by digest: what to pull and what it must turn out to be. */
export interface PinnedImage {
  /** `<registry>/<image>@<manifest digest>`: the only reference pulled. */
  ref: string;
  /** The arch's manifest digest (what msb reports as the image's digest) and its config digest (the second check). */
  manifest: string;
  config: string;
  /** The image index's digest, both arches (`house images`, doctor): shown only, never pulled by, so no trust rests on it. */
  index: string;
}

/** The pinned image of `image` for `arch` in `lock`; undefined when the lock has none. */
export function pinnedImage(lock: ImageLock, image: string, arch: ImageArch): PinnedImage | undefined {
  const locked = Object.hasOwn(lock.images, image) ? lock.images[image] : undefined;
  if (!locked || !lock.registry) return undefined;
  const { manifest, config } = locked.platforms[arch];
  return { ref: `${lock.registry}/${image}@${manifest}`, manifest, config, index: locked.index };
}

/**
 * Where an agent's image comes from: pinned by digest (`buildable`: a checkout, which may build from its context when
 * the pull fails), built here from the context (a development checkout), or not obtainable (`reason`, in the owner's
 * words: a compiled Household without a lock entry, which never builds and never pulls a tag).
 */
export type ImageSource =
  | { kind: "pinned"; pin: PinnedImage; buildable?: true }
  | { kind: "build" }
  | { kind: "unavailable"; reason: string };

/** `lock` as the file holds it: images sorted, two-space JSON, a final newline. */
export function formatImageLock(lock: ImageLock): string {
  const images = Object.fromEntries(Object.keys(lock.images).sort().map((name) => [name, lock.images[name]!]));
  return `${JSON.stringify({ ...(lock.version ? { version: lock.version } : {}), ...(lock.registry ? { registry: lock.registry } : {}), ...(lock.revision ? { revision: lock.revision } : {}), images }, null, 2)}\n`;
}
