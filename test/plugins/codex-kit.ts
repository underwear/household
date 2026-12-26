import { z } from "zod";
import { knownCredentialSources } from "../../src/app/agents";
import { bundledHarnessImage } from "../../src/app/harness-images";
import { composeHarness, type HarnessRun } from "../../src/app/plugin-harnesses";
import { bundledManifest, bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import type { AgentAdapter } from "../../src/core/agent";
import { declaredKeyEnv, describedHarnessProblem } from "../../src/core/harness-contract";
import type { ManifestHarness } from "../../src/core/plugin-manifest";
import { SOURCE_MARKER } from "../../src/core/secrets";
import { CLAUDE_CODE } from "../../src/plugins/claude-code/daemon";
import { CODEX, codexDriver } from "../../src/plugins/codex/daemon";
import { codexDialogs } from "../../src/plugins/codex/dialogs";
import { codexTranslation } from "../../src/plugins/codex/translate";

/*
 * The Codex plugin (src/plugins/codex/) as tests use it without a daemon: its harness composed as the plugin host
 * composes it (`composeHarness`: its declaration checked by the describe check every plugin harness gets, its markers
 * by source id, its driver's calls shaped and bounded), on a run that never ends, its driver reading with the zod
 * Household hands it. So a test of Codex's behaviour tests what the daemon runs. A daemon started in a test has it
 * from the bundled plugin.
 */

/** The bundled Codex plugin, as Household ships it. */
export const codexBundled = (): BundledPlugin => bundledPlugins().find((each) => bundledManifest(each)?.id === "codex")!;

/** Its manifest's harness entry, validated as the host validates it. */
export const CODEX_MANIFEST: ManifestHarness = bundledManifest(codexBundled())!.provides.harnesses![0]!;

/** A run of the plugin that never ends: its code runs as it is, a degrading said to `degraded`. */
export function codexRun(degraded: string[] = []): HarnessRun {
  return { plugin: "codex", label: "Codex", run: (_what, fn) => fn(), alive: () => true, degrade: (reason) => { degraded.push(reason); }, onEnd: () => {}, generation: 1 };
}

/** Codex's adapter as the daemon composes it with its plugin on. */
export function composedCodex({ run = codexRun() }: { run?: HarnessRun } = {}): AgentAdapter {
  const sources = knownCredentialSources();
  const declared = declaredKeyEnv();
  // Every installed harness's kinds: Claude Code's beside Codex's own (a literal or a suffix may fit none of them).
  const known = { kinds: CLAUDE_CODE.keys.map((kind) => kind.match), markers: [...sources.map((source) => source.marker.prefix), SOURCE_MARKER] };
  const problem = describedHarnessProblem(CODEX, CODEX_MANIFEST, new Map(sources.map((source) => [source.id, source.harness])), declared, known);
  if (problem) throw new Error(`Codex's declaration fails the describe check: ${problem}`);
  return composeHarness(CODEX, codexDriver(z), CODEX_MANIFEST, run, CODEX_IMAGE, (id) => sources.find((source) => source.id === id)?.marker, declared);
}

/** Codex's image folder, as a checkout builds it (`src/plugins/codex/image`). */
export const CODEX_IMAGE: string = (() => {
  const context = bundledHarnessImage(CODEX.name, [codexBundled()], bundledManifest);
  if (typeof context !== "string") throw new Error(context.problem);
  return context;
})();

/** Codex's adapter, composed once (what most tests read: its declarations, its driver on a fake exec). */
export const codexAppServer: AgentAdapter = composedCodex();

/** Its dialogs and its packets' translation, read with the zod Household hands it (as its driver reads them). */
export const { askOf, answerFor } = codexDialogs(z);
export const translatePacket = codexTranslation(z, askOf);
