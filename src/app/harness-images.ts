import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import type { ManifestHarness, PluginManifest } from "../core/plugin-manifest";
import type { BundledPlugin } from "./plugins";

/*
 * Where a harness's image comes from, without the plugin host or its registry (p6-design.md A.2.6, A.3): a built-in's
 * is its adapter's context; a bundled plugin's is its folder's `image.context` (from its manifest, on or off). The
 * image's name is `household-agent-<harness>` either way, so the image lock pins them all by name, and a sign-in VM and
 * a bot of that harness share one image.
 */

/** A harness's image as core boots it: its name (the image's tag and cache key), its build context, and its user's home. */
export interface UtilityImage { name: string; context: string; home: string }

/** The image a harness runs from, by its name (`household-agent-<harness>`): what the image lock pins. */
export const harnessImageName = (harness: string) => `household-agent-${harness}`;

/**
 * Folder `context` (`./image`) of a plugin's folder `folder`, as it really is on disk, for harness `name`: a link out of
 * the plugin's folder is no image of the plugin's. Why not, in the owner's words.
 */
export function harnessImageFolder(folder: string, context: string, name: string): string | { problem: string } {
  const path = join(folder, context.replace(/^\.\//, ""));
  try {
    const real = realpathSync(path), root = realpathSync(folder);
    if (real === root || !real.startsWith(`${root}${sep}`)) return { problem: `its harness ${name}'s image folder leads out of the plugin's folder` };
  } catch { return { problem: `its harness ${name}'s image folder is missing` }; }
  return path;
}

/** How a bundled plugin's manifest is read (validated, with what it keeps from before): `app/plugins.ts`'s `bundledManifest`. */
export type ManifestOf = (plugin: BundledPlugin) => PluginManifest | undefined;

/** The bundled plugin providing harness `name`, with its manifest entry (`id`: only that plugin's). */
function bundledHarness(name: string, bundled: readonly BundledPlugin[], manifestOf: ManifestOf, id?: string): { plugin: BundledPlugin; manifest: PluginManifest; harness: ManifestHarness } | undefined {
  for (const plugin of bundled) {
    const manifest = manifestOf(plugin);
    if (!manifest || (id !== undefined && manifest.id !== id)) continue;
    const harness = manifest.provides.harnesses?.find((each) => each.name === name);
    if (harness) return { plugin, manifest, harness };
  }
  return undefined;
}

/**
 * The build context of bundled harness `name`'s image: the folder of the bundled plugin whose manifest provides it and
 * its `image.context`, contained by realpath; whatever that plugin's state (on, off, failed, replaced by an override,
 * which runs on the bundled image anyway). Why not, in the owner's words. `PluginHost`'s image folder is this one.
 */
export function bundledHarnessImage(name: string, bundled: readonly BundledPlugin[], manifestOf: ManifestOf, id?: string): string | { problem: string } {
  const found = bundledHarness(name, bundled, manifestOf, id);
  const image = found?.harness.image;
  if (!found || !image || !("context" in image)) return { problem: `its harness ${name} has no image folder Household knows` };
  const folder = found.plugin.folder?.();
  if (!folder) return { problem: `Household does not know where its harness ${name}'s image folder is` };
  return harnessImageFolder(folder, image.context, name);
}

/** A harness's image as `house images` and `house doctor` list it: `harness` as shown (an off plugin's marked so). */
export interface HarnessImage { harness: string; image: string; context: string }

/**
 * Every harness's image (`house images`, `house doctor`): core's adapters', then every bundled plugin's harness from its
 * manifest, on or off, by name (the lock pins them all, and sign-in VMs use one: p6-design.md A.2.6). `on`: whether the
 * config has a plugin on; one off is marked "(plugin off)". A context that can't be resolved here (a release has no
 * plugin folders: its images are pinned by name) is given as its folder's path.
 */
export function harnessImages(core: Iterable<{ name: string; imageContext: string }>, bundled: readonly BundledPlugin[], manifestOf: ManifestOf, on: (plugin: string) => boolean = () => true): HarnessImage[] {
  const out: HarnessImage[] = [...core].map((agent) => ({ harness: agent.name, image: harnessImageName(agent.name), context: agent.imageContext }));
  for (const plugin of bundled) {
    const manifest = manifestOf(plugin);
    for (const harness of manifest?.provides.harnesses ?? []) {
      if (out.some((each) => each.image === harnessImageName(harness.name)) || !harness.image || !("context" in harness.image)) continue;
      const found = bundledHarnessImage(harness.name, [plugin], manifestOf);
      const context = typeof found === "string" ? found : join(plugin.folder?.() ?? "", harness.image.context.replace(/^\.\//, ""));
      out.push({ harness: on(manifest!.id) ? harness.name : `${harness.name} (plugin off)`, image: harnessImageName(harness.name), context });
    }
  }
  return out;
}
