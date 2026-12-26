import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { pluginSection, type ManifestHarness, type PluginManifest } from "../core/plugin-manifest";
import { pluginSettings } from "../core/plugin-settings";
import { COMPILED } from "../infra/release";
import type { BundledPlugin } from "./plugins";

/*
 * Where a harness's image comes from, without the plugin host or its registry (p6-design.md A.2.6, A.3): a built-in's
 * is its adapter's context; a bundled plugin's is its folder's `image.context` (from its manifest, on or off). The
 * image's name is `household-agent-<harness>` either way, so the image lock pins them all by name, and a sign-in VM and
 * a bot of that harness share one image.
 */

/**
 * A harness's image as core boots it: its name (the image's tag and cache key), its build context (none in a release:
 * pinned by its lock, by name), and its user's home.
 */
export interface UtilityImage { name: string; context?: string; home: string }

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
 * Where bundled harness `name`'s image comes from, whatever its plugin's state (on, off, failed, replaced by an
 * override, which runs on the bundled image anyway): in a release (`compiled`), lock first: its plugins have no folder,
 * and the image is the lock's, by its name (`household-agent-<name>`), with no context (`{}`); in a checkout, its folder's
 * `image.context` (`bundledHarnessImage`). Why not, in the owner's words. The plugin host's harness and the sign-in
 * VMs of a source both take it from here.
 */
export function harnessImageOf(name: string, bundled: readonly BundledPlugin[], manifestOf: ManifestOf, id?: string, compiled = COMPILED): { context?: string } | { problem: string } {
  const found = bundledHarness(name, bundled, manifestOf, id);
  if (!found?.harness.image || !("context" in found.harness.image)) return { problem: `its harness ${name} has no image folder Household knows` };
  // A release builds nothing: its harness images are pinned by its lock, whatever folder a plugin might name.
  if (compiled) return {};
  const context = bundledHarnessImage(name, bundled, manifestOf, id);
  return typeof context === "string" ? { context } : context;
}

/**
 * The build context of bundled harness `name`'s image: the folder of the bundled plugin whose manifest provides it and
 * its `image.context`, contained by realpath; whatever that plugin's state (on, off, failed, replaced by an override,
 * which runs on the bundled image anyway). Why not, in the owner's words. A checkout's (`harnessImageOf`).
 */
export function bundledHarnessImage(name: string, bundled: readonly BundledPlugin[], manifestOf: ManifestOf, id?: string): string | { problem: string } {
  const found = bundledHarness(name, bundled, manifestOf, id);
  const image = found?.harness.image;
  if (!found || !image || !("context" in image)) return { problem: `its harness ${name} has no image folder Household knows` };
  const folder = found.plugin.folder?.();
  if (!folder) return { problem: `Household does not know where its harness ${name}'s image folder is` };
  return harnessImageFolder(folder, image.context, name);
}

/**
 * A harness's image as `house images` and `house doctor` list it: `harness` as shown (an off plugin's marked so);
 * `context` none when Household doesn't know its plugin's folder (a release's are pinned by name, never built).
 */
export interface HarnessImage { harness: string; image: string; context?: string }

/**
 * What the daemon makes of bundled plugin `manifest` from its section (`section`, as household.yaml has it), before any
 * of its code runs (plugin-host `wants` and its start): `blocked` (why it can't start: an older Household's local copy
 * of its id, app/plugin-inherited.ts), a section that can't be read and, wanted on, settings its manifest refuses fail
 * it, with why in its words; else on as its `enabled`, else its manifest's default. `settings` false: its settings are
 * not judged (a running Household's plugin keeps the ones it had when an edit is refused: its own state says).
 */
export function bundledWanted(section: unknown, manifest: Pick<PluginManifest, "defaultEnabled" | "settings">, blocked?: string, settings = true): { on: boolean; problem?: string } {
  if (blocked !== undefined) return { on: false, problem: blocked };
  let wanted: ReturnType<typeof pluginSection>;
  try { wanted = pluginSection(section); } catch (error) { return { on: false, problem: (error as Error).message }; }
  if (!(wanted.enabled ?? manifest.defaultEnabled) || !settings) return { on: wanted.enabled ?? manifest.defaultEnabled };
  try { pluginSettings(manifest, wanted.settings); } catch (error) { return { on: false, problem: `its settings in household.yaml: ${(error as Error).message}` }; }
  return { on: true };
}

/**
 * Whether the config (`sections`: its `plugins`) has bundled plugin `id` on, or failed (`bundledWanted`). No sections
 * (no config to read): every one is on, but one that can't start (`blocked`, app/plugin-inherited.ts). `settings` as
 * `bundledWanted` has it.
 */
export function pluginWantedOn(sections: Readonly<Record<string, unknown>> | undefined, bundled: readonly BundledPlugin[], manifestOf: ManifestOf, blocked: ReadonlyMap<string, string> = new Map(), settings = true): (id: string) => boolean | "failed" {
  return (id) => {
    const manifest = bundled.map(manifestOf).find((each) => each?.id === id);
    if (blocked.has(id)) return "failed";
    if (!sections) return true;
    if (!manifest) return false;
    const wanted = bundledWanted(Object.hasOwn(sections, id) ? sections[id] : undefined, manifest, undefined, settings);
    return wanted.problem !== undefined ? "failed" : wanted.on;
  };
}

/**
 * Every harness's image (`house images`, `house doctor`): core's adapters' and every bundled plugin's harness from its
 * manifest, on or off, in the order of their names (the lock pins them all, and sign-in VMs use one: p6-design.md
 * A.2.6). `on`: whether the config has a plugin on; one off is marked "(plugin off)". A plugin whose folder Household doesn't know has no context
 * (a release's images are pinned by name: `imageSources` says "no image context" where it would build).
 */
export function harnessImages(core: Iterable<{ name: string; imageContext?: string | undefined }>, bundled: readonly BundledPlugin[], manifestOf: ManifestOf, on: (plugin: string) => boolean | "failed" = () => true): HarnessImage[] {
  const out: HarnessImage[] = [...core].map((agent) => ({ harness: agent.name, image: harnessImageName(agent.name), ...(agent.imageContext === undefined ? {} : { context: agent.imageContext }) }));
  for (const plugin of bundled) {
    const manifest = manifestOf(plugin);
    for (const harness of manifest?.provides.harnesses ?? []) {
      if (out.some((each) => each.image === harnessImageName(harness.name)) || !harness.image || !("context" in harness.image)) continue;
      // Its folder's context, as found; a folder Household knows whose context isn't there is given as it would be (a
      // build says why); none when it knows no folder for it.
      const folder = plugin.folder?.();
      const found = folder ? bundledHarnessImage(harness.name, [plugin], manifestOf) : undefined;
      const context = typeof found === "string" ? found : folder ? join(folder, harness.image.context.replace(/^\.\//, "")) : undefined;
      const state = on(manifest!.id);
      out.push({ harness: state === true ? harness.name : `${harness.name} (plugin ${state === "failed" ? "failed" : "off"})`, image: harnessImageName(harness.name), ...(context === undefined ? {} : { context }) });
    }
  }
  return out.sort((a, b) => (a.image < b.image ? -1 : a.image > b.image ? 1 : 0));
}
