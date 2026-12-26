import { byHarnessName, knownAgents, knownCredentialSources, type Agents, type HarnessMap, type InstalledHarness } from "../../src/app/agents";
import { bundledHarnessImage } from "../../src/app/harness-images";
import { composeHarness, type HarnessRun } from "../../src/app/plugin-harnesses";
import { bundledHarnesses, bundledManifest, bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import type { AgentAdapter, HarnessFacts } from "../../src/core/agent";
import { declaredKeyEnv, describedHarnessProblem } from "../../src/core/harness-contract";
import type { ManifestHarness } from "../../src/core/plugin-manifest";
import { SOURCE_MARKER } from "../../src/core/secrets";
import { CLAUDE_CODE, claudeDriver, type Sleep } from "../../src/plugins/claude-code/daemon";
import { CODEX } from "../../src/plugins/codex/daemon";
import { codexAppServer } from "./codex-kit";

/*
 * The Claude Code plugin (src/plugins/claude-code/) as tests use it without a daemon: its harness composed as the plugin
 * host composes it (`composeHarness`: its declaration checked by the describe check every plugin harness gets, its
 * markers by source id, its driver's calls shaped and bounded), on a run that never ends and waits on real timers. So a
 * test of Claude Code's behaviour tests what the daemon runs. A daemon started in a test has it from the bundled plugin.
 */

/** The bundled Claude Code plugin, as Household ships it. */
export const claudeCodeBundled = (): BundledPlugin => bundledPlugins().find((each) => bundledManifest(each)?.id === "claude-code")!;

/** Its manifest's harness entry, validated as the host validates it. */
export const CLAUDE_CODE_MANIFEST: ManifestHarness = bundledManifest(claudeCodeBundled())!.provides.harnesses![0]!;

/** A run of the plugin that never ends: its code runs as it is, a degrading said to `degraded`. */
export function claudeRun(degraded: string[] = []): HarnessRun {
  return { plugin: "claude-code", label: "Claude Code", run: (_what, fn) => fn(), alive: () => true, degrade: (reason) => { degraded.push(reason); }, onEnd: () => {}, generation: 1 };
}

/** Claude Code's adapter as the daemon composes it with its plugin on, its driver waiting with `sleep`. */
export function composedClaudeCode({ sleep = Bun.sleep, run = claudeRun() }: { sleep?: Sleep; run?: HarnessRun } = {}): AgentAdapter {
  const sources = knownCredentialSources();
  const declared = declaredKeyEnv();
  const known = { kinds: CODEX.keys.map((kind) => kind.match), markers: [...sources.map((source) => source.marker.prefix), SOURCE_MARKER] };
  const problem = describedHarnessProblem(CLAUDE_CODE, CLAUDE_CODE_MANIFEST, new Map(sources.map((source) => [source.id, source.harness])), declared, known);
  if (problem) throw new Error(`Claude Code's declaration fails the describe check: ${problem}`);
  const context = bundledHarnessImage(CLAUDE_CODE.name, [claudeCodeBundled()], bundledManifest);
  if (typeof context !== "string") throw new Error(context.problem);
  return composeHarness(CLAUDE_CODE, claudeDriver(sleep), CLAUDE_CODE_MANIFEST, run, context, (id) => sources.find((source) => source.id === id)?.marker, declared);
}

/** Claude Code's image folder, as a checkout builds it (`src/plugins/claude-code/image`). */
export const CLAUDE_IMAGE: string = (() => {
  const context = bundledHarnessImage(CLAUDE_CODE.name, [claudeCodeBundled()], bundledManifest);
  if (typeof context !== "string") throw new Error(context.problem);
  return context;
})();

/** Claude Code's adapter, composed once (what most tests read: its declarations, its driver on a fake exec). */
export const claudeCodeTmux: AgentAdapter = composedClaudeCode();

/** Core's harnesses (none) and the Codex plugin's, composed as the daemon composes it with its plugin on. */
export function withCodex<A extends HarnessFacts = AgentAdapter>(codex: A = codexAppServer as unknown as A): HarnessMap<A> {
  const installed: InstalledHarness[] = bundledHarnesses().map((each) => (each.name === codex.name ? { ...each, on: true } : each));
  return Object.assign(byHarnessName([...(knownAgents() as unknown as HarnessMap<A>), [codex.name, codex] as const]), { installed: () => installed });
}

/**
 * The harnesses a daemon has with the bundled plugins on, without one: core's (none), Codex's (`core`, unless a test
 * gives another map) and Claude Code's, by name, every bundled harness installed (those in the map on). What tests of
 * placement, the config check and setup judge with.
 */
export function withClaudeCode<A extends HarnessFacts = AgentAdapter>(core: HarnessMap<A> = withCodex<A>(), claude: A = claudeCodeTmux as unknown as A): HarnessMap<A> {
  const on = new Set([claude.name, ...core.keys()]);
  const installed: InstalledHarness[] = bundledHarnesses().map((each) => (on.has(each.name) ? { ...each, on: true } : each));
  return Object.assign(byHarnessName([...core, [claude.name, claude] as const]), { installed: () => installed });
}

/** `withClaudeCode()` as the daemon's live map type. */
export const claudeAgents = (): Agents => withClaudeCode();
