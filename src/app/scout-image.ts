import { createHash } from "node:crypto";
import { imageArch, pinnedImage, type ImageLock } from "../core/image-lock";
import type { ScoutImage } from "../core/scouts";
import { harnessImageName } from "./harness-images";

/*
 * The image a scout run boots, as its Run card shows it and the run is frozen to (scouts v2.1 §1.5, amendment 2). The
 * seam P1.3 switches: until the standard scout image ships, a run boots its harness's image (the one its bots use), so
 * this names that image and its config digest. A compiled release knows the digest from its embedded image lock; a
 * checkout builds the image itself, and its digest stands for that build (the harness's image name and the release).
 */

export interface ScoutImageOptions {
  /** The embedded image lock (a release's), or the committed placeholder (a checkout). */
  lock: ImageLock;
  /** This Household's version. */
  release: string;
  /** `process.arch` unless a test says. */
  arch?: string;
}

/** A digest's short form, as cards show it: `sha256:` and twelve hex digits. */
const short = (digest: string) => `sha256:${digest.replace(/^sha256:/, "").slice(0, 12)}`;

/**
 * The image a scout of harness `harness` (`label`: what people call it) boots now: the pinned config digest of its
 * harness image for this machine's arch when the release has one, else a digest of what a checkout builds.
 */
export function scoutImageOf(harness: string, label: string, { lock, release, arch = process.arch }: ScoutImageOptions): ScoutImage {
  const oci = imageArch(arch);
  const pin = oci ? pinnedImage(lock, harnessImageName(harness), oci) : undefined;
  const digest = pin ? pin.config : createHash("sha256").update(JSON.stringify({ image: harnessImageName(harness), release, built: "here" })).digest("hex");
  return { label: `${label} image`, release, digest: short(digest) };
}
