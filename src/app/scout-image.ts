import { imageArch } from "../core/image-lock";
import { pinnedScoutImage, scoutImageName, type ScoutImageLock } from "../core/scout-image-lock";
import { scoutImageLabel, type ScoutImage } from "../core/scouts";

/*
 * The image a scout run boots, as its Run card shows it and the run is frozen to (scouts v2.1 §1.5, amendment 2): its
 * harness's standard scout image (`household-scout-<harness>`), named by its config digest, whole, as the release's
 * embedded scout lock pins it (its identity), and shown by its manifest digest for this arch (what `house images` shows). A checkout builds the image itself and has no pinned digest: it says so, and claims none.
 * What the runtime resolves for the VM (`PetPlane.scoutImage`) comes first; this is what a runtime that cannot say
 * before it makes one shows.
 */

export interface ScoutImageOptions {
  /** The embedded scout image lock (a release's), or the committed placeholder (a checkout). */
  lock: ScoutImageLock;
  /** This Household's version. */
  release: string;
  /** `process.arch` unless a test says. */
  arch?: string;
}

/**
 * The image a scout of harness `harness` (`label`: what people call it) boots: the pinned config and manifest digests of
 * its standard scout image for this machine's arch when the release has one, else that this checkout builds it.
 */
export function scoutImageOf(harness: string, label: string, { lock, release, arch = process.arch }: ScoutImageOptions): ScoutImage {
  const oci = imageArch(arch);
  const pin = oci ? pinnedScoutImage(lock, scoutImageName(harness), oci) : undefined;
  return { label: scoutImageLabel(label), release, ...(pin ? { digest: pin.config, manifest: pin.manifest } : { built: "checkout" as const }) };
}
