import { imageSources, imageStatusLine, imageStatuses } from "../app/agent-images";
import { knownAgents } from "../app/agents";
import { agentImage } from "../app/pet-plane";
import { askDaemonMicrosandbox, microvmRuntime } from "../app/runtime-services";
import type { Paths } from "../infra/paths";
import { inline, say } from "./print";

/**
 * `house images [pull]`: each harness's image (pinned by digest in a release) and whether microsandbox holds it,
 * verified; `pull` downloads and verifies the pinned ones it does not hold (`house update` runs the new release's, so
 * its restart waits for no download). A failure sets the exit code; nothing falls back to a tag.
 */
export async function images(paths: Paths, pull: boolean): Promise<void> {
  // A fenced daemon, or one that cannot say: refused. A running one: its validated storage. None: a snapshot of its own.
  const daemon = await askDaemonMicrosandbox(paths);
  const runtime = microvmRuntime(paths, daemon.running ? daemon.pin : undefined);
  const harnesses = [...knownAgents().values()].map((agent) => ({ harness: agent.name, image: agentImage(agent), context: agent.imageContext }));
  const statuses = await imageStatuses(harnesses, imageSources(), (ref) => runtime.invoke(["image", "inspect", ref, "--format", "json"]));
  let failed = false;
  for (const status of statuses) {
    if (pull && status.source.kind === "pinned" && status.state !== "verified") {
      try {
        await runtime.pullPinned(status.source.pin, () => say(`downloading the image of ${status.harness}…`));
        status.state = "verified";
      } catch (error) {
        say(`✗ image of ${status.harness}: ${inline((error as Error).message)}`);
        failed = true;
        continue;
      }
    }
    const { ok, text } = imageStatusLine(status);
    say(`${ok ? "✓" : "✗"} ${text}`);
    if (!ok) failed = true;
  }
  process.exitCode = failed ? 1 : 0;
}
