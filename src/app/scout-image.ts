import { imageArch, pinnedImage, type ImageLock } from "../core/image-lock";
import type { ScoutImage } from "../core/scouts";
import { harnessImageName } from "./harness-images";

/*
 * The image a scout run boots, as its Run card shows it and the run is frozen to (scouts v2.1 §1.5, amendment 2). The
 * seam P1.3 switches: until the standard scout image ships, a run boots its harness's image (the one its bots use), so
 * this names that image and its config digest, whole, as the release's embedded image lock pins it. A checkout builds
 * the image itself and has no pinned digest: it says so, and claims none.
 */

export interface ScoutImageOptions {
  /** The embedded image lock (a release's), or the committed placeholder (a checkout). */
  lock: ImageLock;
  /** This Household's version. */
  release: string;
  /** `process.arch` unless a test says. */
  arch?: string;
}

/**
 * The image a scout of harness `harness` (`label`: what people call it) boots now: the pinned config digest of its
 * harness image for this machine's arch when the release has one, else that this checkout builds it.
 */
export function scoutImageOf(harness: string, label: string, { lock, release, arch = process.arch }: ScoutImageOptions): ScoutImage {
  const oci = imageArch(arch);
  const pin = oci ? pinnedImage(lock, harnessImageName(harness), oci) : undefined;
  return { label: `${label} image`, release, ...(pin ? { digest: pin.config } : { built: "checkout" as const }) };
}
