import { imageSources, imageStatusLine, imageStatuses, type ImageStatus } from "../app/agent-images";
import { knownAgents } from "../app/agents";
import { harnessImages, pluginWantedOn } from "../app/harness-images";
import { householdConfig } from "../app/kinds";
import { bundledManifest, bundledPlugins } from "../app/plugins";
import { askDaemonMicrosandbox, microvmRuntime } from "../app/runtime-services";
import { scoutImages, scoutImageSources, scoutImageStatuses, scoutImageStatusLine, type ScoutImageSource } from "../app/scout-images";
import type { PinnedImage } from "../core/image-lock";
import type { Paths } from "../infra/paths";
import { inline, say } from "./print";
import { legacyBlocks } from "../app/plugin-inherited";

/**
 * `house images [pull]`: each harness's image (pinned by digest in a release) and whether microsandbox holds it,
 * verified, then each harness's standard scout image (what every scout boots) the same way; `pull` downloads and
 * verifies the pinned ones it does not hold (`house update` runs the new release's, so its restart and its first scout
 * wait for no download). A failure sets the exit code; nothing falls back to a tag.
 */
export async function images(paths: Paths, pull: boolean): Promise<void> {
  // A fenced daemon, or one that cannot say: refused. A running one: its validated storage. None: a snapshot of its own.
  const daemon = await askDaemonMicrosandbox(paths);
  const runtime = microvmRuntime(paths, daemon.running ? daemon.pin : undefined);
  // Every harness's image, a bundled plugin's whether it is on or off (the lock pins them all; a sign-in VM boots one):
  // one the config has off is marked so. A config that can't be read marks none.
  const sections = await householdConfig(paths.configFile).load().then((household) => household.plugins, () => undefined);
  const bundled = bundledPlugins();
  // One an older Household's local copy of its id keeps from starting is not on (read-only, as the daemon decides).
  const blocked = legacyBlocks(paths.database, bundled, bundledManifest);
  const harnesses = harnessImages(knownAgents().values(), bundled, bundledManifest, pluginWantedOn(sections, bundled, bundledManifest, blocked));
  const inspect = (ref: string) => runtime.invoke(["image", "inspect", ref, "--format", "json"]);
  const statuses = await imageStatuses(harnesses, imageSources(), inspect);
  const scoutStatuses = await scoutImageStatuses(scoutImages(harnesses), scoutImageSources(), inspect);
  const failed = await reportImages({ statuses, scouts: scoutStatuses, pull, pullPinned: (pin, onPull) => runtime.pullPinned(pin, onPull), say });
  for (const words of blocked.values()) say(`! ${words}`);
  process.exitCode = failed ? 1 : 0;
}

/**
 * What `house images` prints, line by line through `print`: each harness's image, then each standard scout image, each
 * pulled first with `pull` when pinned and not verified. Resolves to whether any line is a failure.
 */
export async function reportImages({ statuses, scouts, pull, pullPinned, say: print }: {
  statuses: ImageStatus[];
  scouts: ImageStatus<ScoutImageSource>[];
  pull: boolean;
  pullPinned: (pin: PinnedImage, onPull: () => void) => Promise<unknown>;
  say: (text: string) => void;
}): Promise<boolean> {
  let failed = false;
  for (const status of statuses) {
    if (pull && status.source.kind === "pinned" && status.state !== "verified") {
      try {
        await pullPinned(status.source.pin, () => print(`downloading the image of ${status.harness}…`));
        status.state = "verified";
      } catch (error) {
        print(`✗ image of ${status.harness}: ${inline((error as Error).message)}`);
        failed = true;
        continue;
      }
    }
    const { ok, text } = imageStatusLine(status);
    print(`${ok ? "✓" : "✗"} ${text}`);
    if (!ok) failed = true;
  }
  for (const status of scouts) {
    if (pull && status.source.kind === "pinned" && status.state !== "verified") {
      try {
        await pullPinned(status.source.pin, () => print(`downloading the standard scout image of ${status.harness}…`));
        status.state = "verified";
      } catch (error) {
        print(`✗ standard scout image of ${status.harness}: ${inline((error as Error).message)}`);
        failed = true;
        continue;
      }
    }
    const { ok, text, warning } = scoutImageStatusLine(status);
    print(`${!ok ? "✗" : warning ? "!" : "✓"} ${text}`);
    if (!ok) failed = true;
  }
  return failed;
}
