import type { AgentAdapter, AgentModel, Exec, SourceUse, SubscriptionMarker } from "../core/agent";
import { HouseholdError } from "../core/errors";
import { allowanceOf, dialogOf, eventsOf, harnessKeys, harnessTarget, interruptOf, modelsOf, readyOf, screenChoiceOf, screenDialogOf, sendResultOf } from "../core/harness-contract";
import { CORE_LAUNCH_NAMES, harnessEnvProblem } from "../core/harness-env";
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

/** A described function's answer, or `fallback` when it throws (the plugin was degraded by its wrapper already). */
function quietly<T>(fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

/**
 * The agent adapter of plugin harness `described` (checked against `manifest`), its driver `driver`. `imageContext`:
 * the build context of its image (the plugin's `image.context`, or the bundled one's for an override). `marker`: the
 * marker of a credential source Household has, by id (a source use names its source; core resolves its marker).
 */
export function composeHarness(described: DescribedHarness, driver: HarnessDriver, manifest: ManifestHarness, run: HarnessRun, imageContext: string, marker: (source: string) => SubscriptionMarker | undefined): AgentAdapter {
  const declared = harnessKeys(described);
  const accepts: SourceUse[] = declared.accepts.flatMap((use) => { const found = marker(use.source); return found ? [{ ...use, marker: found }] : []; });
  const call = <T>(what: string, fn: () => T): T => run.run(what, fn);
  const exec = (given: Exec) => boundExec(given, run.alive);
  const acceptsModel = (id: string) => described.models.includes(id) || quietly(() => described.acceptsModel?.(id) === true, false);
  const kinds = described.keys.map((kind) => `${kind.kind} (${kind.match.prefix}…)`);
  const rules = { coreNames: CORE_LAUNCH_NAMES, keyNames: declared.keyNames };
  const files = described.files;
  return {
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
      const problem = harnessEnvProblem(given, rules);
      if (problem) {
        // Its own code's fixed property, never the owner's text: the plugin is blamed, nothing is launched with it.
        run.degrade(problem);
        throw new HouseholdError(`harness ${described.name} (plugin ${run.label}): ${problem}; nothing is launched with it`);
      }
      return { ...(given as Record<string, string>) };
    },
    async isReady(given, mode) { return readyOf(await call("its isReady", () => driver.isReady(exec(given), mode))); },
    ...(driver.isIdle ? { isIdle: async (given: Exec) => (await call("its isIdle", () => driver.isIdle!(exec(given)))) === true } : {}),
    // Its payload is the bot's (untrusted): a throw is no event, and what it gives is checked event by event.
    translate: (payload) => quietly(() => eventsOf(call("its translate", () => driver.translate(payload))), []),
    ...(driver.dialogs ? { dialogs: {
      ask: (payload: unknown) => quietly(() => dialogOf(call("its dialogs' ask", () => driver.dialogs!.ask(payload))), undefined),
      answer: (payload: unknown, answer: Parameters<NonNullable<HarnessDriver["dialogs"]>["answer"]>[1]) => call("its dialogs' answer", () => driver.dialogs!.answer(payload, answer)),
    } } : {}),
    async send(given, text, canSubmit, wait) { return sendResultOf(await call("its send", () => driver.send(exec(given), text, canSubmit, wait))); },
    ...(driver.interrupt ? { interrupt: async (given: Exec, still?: () => boolean) => interruptOf(await call("its interrupt", () => driver.interrupt!(exec(given), still))) } : {}),
    async dialogVisible(given) { const seen = await call("its dialogVisible", () => driver.dialogVisible(exec(given))); return seen === true ? true : seen === false ? false : undefined; },
    ...(driver.screenDialog ? { screenDialog: {
      read: async (given: Exec) => screenDialogOf(await call("its screen dialog's read", () => driver.screenDialog!.read(exec(given)))),
      choose: async (given: Exec, dialog: Parameters<NonNullable<HarnessDriver["screenDialog"]>["choose"]>[1], key: string, still?: () => boolean) => screenChoiceOf(await call("its screen dialog's choose", () => driver.screenDialog!.choose(exec(given), dialog, key, still))),
    } } : {}),
    ...(driver.listModels ? { listModels: async (given: Exec, key: { provider: string; kind: string; account?: string }): Promise<AgentModel[]> => {
      // From the bot's VM, where the bot can forge it: a picker only, each id one it accepts (checked again at placement).
      const models = modelsOf(await call("its listModels", () => driver.listModels!(exec(given), { ...key })), acceptsModel);
      if (!models) throw new HouseholdError(`${described.label} gave no list of models`);
      return models;
    } } : {}),
  };
}
