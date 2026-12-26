import type { AgentAdapter, AgentModel, Exec, SourceUse, SubscriptionMarker } from "../core/agent";
import { probeContexts } from "./agents";
import { HouseholdError } from "../core/errors";
import { allowanceOf, dialogOf, eventsOf, harnessKeys, harnessTarget, interruptOf, modelsOf, readyOf, screenChoiceOf, screenDialogOf, sendResultOf } from "../core/harness-contract";
import { CORE_LAUNCH_NAMES, envSnapshot, harnessEnvProblem } from "../core/harness-env";
import type { DescribedHarness, HarnessDriver } from "../core/plugin";
import type { ManifestHarness } from "../core/plugin-manifest";

/*
 * A plugin's harness as core runs it (p6-design.md §2.2, §2.3, §2.8): what it described and the driver it contributed,
 * made into an agent adapter whose every call into its code runs as the plugin's (`run`: `PluginHost.call` under its
 * activation), whose answers are shaped before core reads them, whose environment is checked (core/harness-env.ts), and
 * whose exec handles are bound to the activation: once it ends they run nothing.
 */

/** How a composed harness reaches its plugin: its code run under the activation, whether that lives, its degrading. */
export interface HarnessRun {
  /** The plugin's id and label (for the owner's words). */
  plugin: string;
  label: string;
  /** Runs `fn` as the plugin's code under its activation (refused once that ends). */
  run<T>(what: string, fn: () => T): T;
  /** The activation is alive: its exec handles run. */
  alive(): boolean;
  /** The plugin works with errors now (`reason`, in the owner's words). */
  degrade(reason: string): void;
}

/**
 * `exec` bound to the activation (§2.8): once it has ended, every command resolves `fenced` without anything spawned,
 * and the guard the runtime asks right before it spawns one refuses too (a paste half typed is fenced at its next key).
 */
export function boundExec(exec: Exec, alive: () => boolean): Exec {
  return (command, stdin, still, mark) => {
    if (!alive()) return Promise.resolve({ ok: false, output: "", fenced: true });
    return exec(command, stdin, () => alive() && (still?.() ?? true), mark);
  };
}

/**
 * Runs `fn` with an exec handle that lives only while this call does (p6-design.md §2.8, "made per call"): bound to the
 * activation, and closed once the call settles, so a handle a driver kept can never run a command later, whatever the
 * bot has become since (moved to another harness, deleted and made again under its name). Within the call, the exec
 * core gave targets that bot's VM as every harness's does.
 */
async function scoped<T>(given: Exec, alive: () => boolean, fn: (exec: Exec) => Promise<T>): Promise<T> {
  let open = true;
  try { return await fn(boundExec(given, () => open && alive())); } finally { open = false; }
}

/** A described function's answer, or `fallback` when it throws (the plugin was degraded by its wrapper already). */
function quietly<T>(fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

/**
 * The agent adapter of plugin harness `described` (checked against `manifest`), its driver `driver`. `imageContext`:
 * the build context of its image (the plugin's `image.context`, or the bundled one's for an override). `marker`: the
 * marker of a credential source Household has, by id (a source use names its source; core resolves its marker).
 */
// TODO(P6.5b): race each driver promise against the activation's end, with a bound per method (a send's, a stop's), so a
// promise that never settles holds nothing up; and turn a plugin's `refused` into `stuck` once a writing exec of the call
// was spawned (core's `sendRecord`, p6-design.md §2.8), as P-6 does for the built-in harnesses.
export function composeHarness(described: DescribedHarness, driver: HarnessDriver, manifest: ManifestHarness, run: HarnessRun, imageContext: string, marker: (source: string) => SubscriptionMarker | undefined, keyNames: ReadonlySet<string>): AgentAdapter {
  const declared = harnessKeys(described, keyNames);
  const accepts: SourceUse[] = declared.accepts.flatMap((use) => { const found = marker(use.source); return found ? [{ ...use, marker: found }] : []; });
  const call = <T>(what: string, fn: () => T): T => run.run(what, fn);
  const per = <T>(given: Exec, fn: (exec: Exec) => Promise<T>) => scoped(given, run.alive, fn);
  const acceptsModel = (id: string) => described.models.includes(id) || quietly(() => described.acceptsModel?.(id) === true, false);
  const kinds = described.keys.map((kind) => `${kind.kind} (${kind.match.prefix}…)`);
  const rules = { coreNames: CORE_LAUNCH_NAMES, keyNames: declared.keyNames };
  const files = described.files;
  const adapter: AgentAdapter = {
    name: described.name,
    label: described.label,
    ...(described.description === undefined ? {} : { description: described.description }),
    ...(described.setup === undefined ? {} : { setup: described.setup }),
    imageContext,
    home: described.home,
    ...(files.skills === undefined ? {} : { skillsDirectory: files.skills }),
    ...(files.workspaceSkills === undefined ? {} : { workspaceSkillsDirectory: files.workspaceSkills }),
    ...(files.instructions === undefined ? {} : { workspaceInstructionsFile: files.instructions }),
    ...(files.instructionOverrides === undefined ? {} : { instructionOverrides: files.instructionOverrides }),
    ...(files.formerInstructions === undefined ? {} : { formerInstructionsFiles: files.formerInstructions }),
    ...(files.session === undefined ? {} : { sessionFile: files.session }),
    ...(described.attach === undefined ? {} : { attach: [...described.attach] }),
    ...(described.terminalSnapshot === undefined ? {} : { terminalSnapshot: described.terminalSnapshot }),
    models: described.models,
    defaultModel: described.defaultModel,
    acceptsModel,
    ...(described.modelOptions ? { modelOptions: (model: string) => quietly(() => modelsOf([described.modelOptions!(model)], () => true)?.[0], undefined) ?? { id: model, label: model } } : {}),
    ...(described.acceptsReasoningEffort ? { acceptsReasoningEffort: (model: string, effort: string) => quietly(() => described.acceptsReasoningEffort!(model, effort) === true, false) } : {}),
    ...(described.modes === undefined ? {} : { modes: described.modes }),
    ...(described.settings === undefined ? {} : { settings: described.settings }),
    ...(described.allowance ? { allowance: { target: harnessTarget(described.allowance.target), read: (headers: Headers) => quietly(() => allowanceOf(described.allowance!.read(Object.fromEntries(headers.entries()))), undefined) } } : {}),
    providers: manifest.providers,
    keys: declared.keys,
    ...(accepts.length ? { accepts } : {}),
    // Core's words, from what it declares: never a value, never text of the plugin's.
    keyProblem: `not a key ${described.label} runs on${kinds.length ? `: ${kinds.join(", ")}` : ""}`,
    reservedEnv: manifest.reservedEnv ?? [],
    ...(described.sameSubmission ? { sameSubmission: (typed: string, accepted: string) => quietly(() => described.sameSubmission!(typed, accepted) === true, false) } : {}),
    ...(described.expectedMisses === undefined ? {} : { expectedMisses: described.expectedMisses.map((miss) => ({ ...miss })) }),
    ...(described.dialogWaitMs === undefined ? {} : { dialogWaitMs: described.dialogWaitMs }),
    credentialHeaders: declared.credentialHeaders,
    env(context) {
      let given: unknown;
      try { given = call("its env", () => driver.env(context)); }
      catch (error) {
        if (error instanceof HouseholdError) run.degrade(`its environment could not be made (${error.message})`);
        throw error;
      }
      // Read once: a snapshot of a plain object is what is checked and what is launched (a getter or a Proxy gets no
      // second say between the check and the launch).
      const snapshot = envSnapshot(given);
      const problem = snapshot ? harnessEnvProblem(snapshot, rules) : "its environment is not a map of variables";
      if (problem) {
        // Its own code's fixed property, never the owner's text: the plugin is blamed, nothing is launched with it.
        run.degrade(problem);
        throw new HouseholdError(`harness ${described.name} (plugin ${run.label}): ${problem}; nothing is launched with it`);
      }
      return snapshot as Record<string, string>;
    },
    async isReady(given, mode) { return readyOf(await per(given, (exec) => call("its isReady", () => driver.isReady(exec, mode)))); },
    ...(driver.isIdle ? { isIdle: async (given: Exec) => (await per(given, (exec) => call("its isIdle", () => driver.isIdle!(exec)))) === true } : {}),
    // Its payload is the bot's (untrusted): a throw is no event, and what it gives is checked event by event.
    translate: (payload) => quietly(() => eventsOf(call("its translate", () => driver.translate(payload))), []),
    ...(driver.dialogs ? { dialogs: {
      ask: (payload: unknown) => quietly(() => dialogOf(call("its dialogs' ask", () => driver.dialogs!.ask(payload))), undefined),
      answer: (payload: unknown, answer: Parameters<NonNullable<HarnessDriver["dialogs"]>["answer"]>[1]) => call("its dialogs' answer", () => driver.dialogs!.answer(payload, answer)),
    } } : {}),
    async send(given, text, canSubmit, wait) { return sendResultOf(await per(given, (exec) => call("its send", () => driver.send(exec, text, canSubmit, wait)))); },
    ...(driver.interrupt ? { interrupt: async (given: Exec, still?: () => boolean) => interruptOf(await per(given, (exec) => call("its interrupt", () => driver.interrupt!(exec, still)))) } : {}),
    async dialogVisible(given) { const seen = await per(given, (exec) => call("its dialogVisible", () => driver.dialogVisible(exec))); return seen === true ? true : seen === false ? false : undefined; },
    ...(driver.screenDialog ? { screenDialog: {
      read: async (given: Exec) => screenDialogOf(await per(given, (exec) => call("its screen dialog's read", () => driver.screenDialog!.read(exec)))),
      choose: async (given: Exec, dialog: Parameters<NonNullable<HarnessDriver["screenDialog"]>["choose"]>[1], key: string, still?: () => boolean) => screenChoiceOf(await per(given, (exec) => call("its screen dialog's choose", () => driver.screenDialog!.choose(exec, dialog, key, still)))),
    } } : {}),
    ...(driver.listModels ? { listModels: async (given: Exec, key: { provider: string; kind: string; account?: string }): Promise<AgentModel[]> => {
      // From the bot's VM, where the bot can forge it: a picker only, each id one it accepts (checked again at placement).
      const models = modelsOf(await per(given, (exec) => call("its listModels", () => driver.listModels!(exec, { ...key }))), acceptsModel);
      if (!models) throw new HouseholdError(`${described.label} gave no list of models`);
      return models;
    } } : {}),
  };
  // The variables it sets, found once now (asked with every way a launch differs, its own checks aside): what a
  // workspace secret's variable is checked against, without asking its code again at each edit.
  const envNames = new Set<string>();
  for (const context of probeContexts(adapter)) {
    try { for (const name of Object.keys(envSnapshot(call("its env", () => driver.env(context))) ?? {})) envNames.add(name); } catch { /* that context it can't make: the others say */ }
  }
  return { ...adapter, envNames: [...envNames] };
}
