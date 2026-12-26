import { keyProblemOf, placeholderMatches, probeContexts, sendRecord, type AgentAdapter, type AgentModel, type CallRecord, type Exec, type HarnessFacts, type SourceUse, type SubscriptionMarker } from "../core/agent";
import { HouseholdError } from "../core/errors";
import { allowanceOf, choiceDecided, dialogOf, eventsOf, harnessKeys, type DeclaredKeyEnv, harnessTarget, interruptCut, interruptDecided, interruptOf, modelsOf, readyOf, screenChoiceOf, screenDialogOf, sendCut, sendDecided, sendResultOf } from "../core/harness-contract";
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
  /** Runs `fn` once, as the activation ends (at once if it has). */
  onEnd(fn: () => void): void;
  /** The activation's generation: which run of the plugin's code this is. */
  generation: number;
  /** How long a call of its driver may go on with none of its commands running (by kind), as tests shorten it. */
  bounds?: Partial<DriverBounds>;
}

/**
 * How long a call of a plugin's driver may go on with none of its commands running before core gives up on it (its
 * promise left to itself, its exec handle closed, the plugin degraded), by kind. A driver at work runs commands (a send
 * waiting for its agent to be idle reads its screen again and again); one with no command running for this long is
 * stuck in its own code, and nothing it holds (a bot's mailbox, a stop) may wait on it for ever.
 */
export interface DriverBounds {
  /** `send`, `interrupt`, a screen dialog's `choose`: what writes. */
  writes: number;
  /** `isReady`, `isIdle`, `dialogVisible`, a screen dialog's `read`, `listModels`. */
  reads: number;
}
export const DRIVER_BOUNDS: DriverBounds = { writes: 60_000, reads: 30_000 };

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
 * Why core stopped waiting for a driver's call: its activation ended, it went on too long with no command running
 * (`late`), or too long after its caller no longer wanted it (`unwanted`: a send's `canWait`, a stop's guard).
 */
type Cut = "ended" | "late" | "unwanted";

/**
 * Runs one call of the driver (`fn`) with an exec handle that lives only while the call does (p6-design.md §2.8, "made
 * per call"): bound to the activation, and closed once the call settles, so a handle a driver kept can never run a
 * command later, whatever the bot has become since (moved to another harness, deleted and made again under its name).
 * Every command goes through the call's record (`sendRecord`): what was marked as writing input, spawned, refused. The
 * call is raced against its activation's end, against `idleMs` with none of its commands running (`DriverBounds`), and
 * against `idleMs` with its caller no longer wanting it (`unwanted`, asked every so often, whatever the driver's
 * commands: one that loops on reads ignoring its guard is cut too): cut off by any, it settles at once on `cut`
 * (decided from the record), its exec handle closed, its own promise left to itself. So a promise of a driver that never
 * settles holds nothing up, a bot's mailbox included.
 */
function scoped<T>(given: Exec, alive: () => boolean, ending: Set<() => void>, idleMs: number, fn: (record: CallRecord) => Promise<T>, cut: (record: CallRecord, why: Cut) => T | Promise<T>, unwanted?: () => boolean): Promise<T> {
  let open = true, running = 0, ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = Promise.withResolvers<Cut>();
  let since: number | undefined;
  const watch = unwanted && setInterval(() => {
    let no = true;
    try { no = unwanted(); } catch { /* a guard that throws wants nothing more */ }
    if (!no) { since = undefined; return; }
    since ??= Date.now();
    if (Date.now() - since >= idleMs) stopped.resolve("unwanted");
  }, Math.min(1000, Math.max(5, Math.floor(idleMs / 5))));
  if (watch) watch.unref?.();
  const arm = () => {
    clearTimeout(timer);
    if (!open || running > 0) return;
    timer = setTimeout(() => stopped.resolve("late"), idleMs);
    timer.unref?.();
  };
  // Its activation ended: no command of it starts from now on (`boundExec`), and those already handed to the runtime
  // settle first (each within the runtime's own bound), so the record says whether one that writes was really spawned.
  const counted: Exec = async (command, stdin, still, mark) => {
    running++;
    clearTimeout(timer);
    try { return await given(command, stdin, still, mark); } finally {
      running--;
      if (ended && running === 0) stopped.resolve("ended");
      arm();
    }
  };
  const record = sendRecord(boundExec(counted, () => open && !ended && alive()));
  const end = () => { ended = true; if (running === 0) stopped.resolve("ended"); };
  ending.add(end);
  if (!alive()) end();
  arm();
  const own = Promise.resolve().then(() => fn(record));
  // Left to itself once cut off: what it does after is nothing of core's (its exec handle runs nothing).
  own.catch(() => {});
  return Promise.race([own.then((value) => ({ value })), stopped.promise.then((why) => ({ why }))])
    .then(async (settled) => {
      if (!("why" in settled)) return settled.value;
      // A command its driver handed in as the activation ended is refused (`boundExec`) a turn later: once it has
      // settled, the record says whether one that writes was really spawned (one refused so was never typed).
      if (settled.why === "ended") await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
      return cut(record, settled.why);
    })
    .finally(() => { open = false; clearTimeout(timer); if (watch) clearInterval(watch); ending.delete(end); });
}

/** What a cut-off call is said to be, after "…": its activation ended, or its driver gave no answer in time. */
const cutWords = (why: Cut) => (why === "ended" ? "its harness stopped" : why === "late" ? "its harness gave no answer in time" : "its harness went on after it was no longer wanted");

/** A described function's answer, or `fallback` when it throws (the plugin was degraded by its wrapper already). */
function quietly<T>(fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

/** Whether a value is one of a harness's per-account placeholders, by its manifest's rule (`placeholderMatches`). */
const placeholderOf = (rule: NonNullable<ManifestHarness["placeholders"]>) => (value: string): boolean => placeholderMatches(rule, value);

/**
 * What core knows of plugin harness `described` (checked against `manifest`) without its driver (p6-design.md A.2.2):
 * its static half, the one maker for the daemon's composed adapter (`composeHarness`) and for daemonless code
 * (`describedHarnesses`), so both judge from the same code. Its files and the variables its driver sets are its
 * manifest's. `marker`: the marker of a credential source Household has, by id (a source use names its source; core
 * resolves its marker). `keyEnv`: what its key env declares, as its describe check found it. What it described that
 * judges a bot's settings and throws is counted (`judgeFailures`: placement keeps that bot as it is) and is no; any
 * other function of it that throws gives core's default.
 */
export function harnessFacts(described: DescribedHarness, manifest: ManifestHarness, marker: (source: string) => SubscriptionMarker | undefined, keyEnv: DeclaredKeyEnv): HarnessFacts {
  const declared = harnessKeys(described, keyEnv);
  const accepts: SourceUse[] = declared.accepts.flatMap((use) => { const found = marker(use.source); return found ? [{ ...use, marker: found }] : []; });
  // What it described, judging a bot's settings: a throw is counted (placement keeps that bot as it is) and is no.
  let judgeFailures = 0;
  const judging = <T>(fn: () => T, fallback: T): T => { try { return fn(); } catch { judgeFailures++; return fallback; } };
  const files = manifest.files;
  return {
    name: described.name,
    label: described.label,
    ...(described.description === undefined ? {} : { description: described.description }),
    ...(described.setup === undefined ? {} : { setup: described.setup }),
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
    acceptsModel: (id: string) => described.models.includes(id) || judging(() => described.acceptsModel?.(id) === true, false),
    ...(described.modelOptions ? { modelOptions: (model: string) => quietly(() => modelsOf([described.modelOptions!(model)], () => true)?.[0], undefined) ?? { id: model, label: model } } : {}),
    ...(described.acceptsReasoningEffort ? { acceptsReasoningEffort: (model: string, effort: string) => judging(() => described.acceptsReasoningEffort!(model, effort) === true, false) } : {}),
    judgeFailures: () => judgeFailures,
    ...(described.modes === undefined ? {} : { modes: described.modes }),
    ...(described.settings === undefined ? {} : { settings: described.settings }),
    ...(described.allowance ? { allowance: { target: harnessTarget(described.allowance.target), read: (headers: Headers) => quietly(() => allowanceOf(described.allowance!.read(Object.fromEntries(headers.entries()))), undefined) } } : {}),
    providers: manifest.providers,
    keys: declared.keys,
    ...(accepts.length ? { accepts } : {}),
    // Core's words, from what it declares (its kinds' `help` checked at describe): never a value.
    keyProblem: keyProblemOf({ label: described.label, keys: declared.keys }, accepts.map((use) => ({ source: use.source, label: use.marker.label }))),
    reservedEnv: manifest.reservedEnv ?? [],
    ...(described.sameSubmission ? { sameSubmission: (typed: string, accepted: string) => quietly(() => described.sameSubmission!(typed, accepted) === true, false) } : {}),
    ...(described.expectedMisses === undefined ? {} : { expectedMisses: described.expectedMisses.map((miss) => ({ ...miss })) }),
    ...(described.dialogWaitMs === undefined ? {} : { dialogWaitMs: described.dialogWaitMs }),
    // A typed key that is its own placeholder (`typedKeyProblem`): the declared fixed end, matched by core.
    ...(manifest.placeholders?.suffix === undefined ? {} : { isPlaceholder: placeholderOf(manifest.placeholders) }),
    credentialHeaders: declared.credentialHeaders,
    // Its account connectors are its manifest's (an override's equal the bundled one's): core places by them alone.
    ...(manifest.accountConnectors ? { accountConnectors: { setting: manifest.accountConnectors.setting, hosts: manifest.accountConnectors.hosts.map(harnessTarget), ...(manifest.accountConnectors.env === undefined ? {} : { env: manifest.accountConnectors.env }) } } : {}),
    envNames: [...manifest.envNames],
  };
}

/**
 * The agent adapter of plugin harness `described` (checked against `manifest`), its driver `driver`: its facts
 * (`harnessFacts`) and the driver half. `imageContext`: the build context of its image (the plugin's `image.context`,
 * or the bundled one's for an override); none in a release, whose image is its lock's, by name. Its driver's `env` must set only what its manifest lists (`envNames`): asked
 * in every probe context now, a name outside fails the activation; at every launch, one outside is refused.
 */
export function composeHarness(described: DescribedHarness, driver: HarnessDriver, manifest: ManifestHarness, run: HarnessRun, imageContext: string | undefined, marker: (source: string) => SubscriptionMarker | undefined, keyEnv: DeclaredKeyEnv): AgentAdapter {
  const facts = harnessFacts(described, manifest, marker, keyEnv);
  const call = <T>(what: string, fn: () => T): T => run.run(what, fn);
  const bounds = { ...DRIVER_BOUNDS, ...run.bounds };
  // The calls under way, each told once as the activation ends (one registration for them all: nothing kept per call).
  const ending = new Set<() => void>();
  run.onEnd(() => { for (const end of [...ending]) end(); });
  /** A call cut off for being late degrades its plugin (its own code held it up); one its activation's end cut off does not. */
  const late = (what: string, why: Cut, kind: keyof DriverBounds) => {
    if (why === "late") run.degrade(`its ${what} went on for ${Math.round(bounds[kind] / 1000)} s with nothing running, and was given up`);
    if (why === "unwanted") run.degrade(`its ${what} went on for ${Math.round(bounds[kind] / 1000)} s after it was no longer wanted, and was given up`);
  };
  /** A read: its answer, or `fallback` once cut off. */
  const per = <T>(what: string, given: Exec, fn: (exec: Exec) => Promise<T>, fallback: () => T): Promise<T> =>
    // Asked of an activation over already: refused as any call into its code is then, nothing run.
    !run.alive() ? Promise.resolve().then(() => fn(boundExec(given, () => false))) : scoped(given, run.alive, ending, bounds.reads, (record) => fn(record.exec), (_record, why) => { late(what, why, "reads"); return fallback(); });
  /** What writes: decided from its record (`sendDecided` and the rest) whatever its driver says, cut off or not. */
  const writing = <T>(what: string, given: Exec, fn: (record: CallRecord) => Promise<T>, cut: (record: CallRecord, why: Cut) => T, unwanted?: () => boolean): Promise<T> =>
    scoped(given, run.alive, ending, bounds.writes, fn, (record, why) => { late(what, why, "writes"); return cut(record, why); }, unwanted);
  /** The driver's answer, shaped, or undefined when it threw (its plugin degraded by `run`). */
  const answer = async <T>(fn: () => Promise<unknown>, shape: (value: unknown) => T): Promise<T | undefined> => {
    try { return shape(await fn()); } catch { return undefined; }
  };
  const acceptsModel = facts.acceptsModel!;
  const rules = { coreNames: CORE_LAUNCH_NAMES, keyNames: new Set(keyEnv.names), declared: new Set(manifest.envNames) };
  const adapter: AgentAdapter = {
    ...facts,
    generation: run.generation,
    ...(imageContext === undefined ? {} : { imageContext }),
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
    async isReady(given, mode) { return readyOf(await per("isReady", given, (exec) => call("its isReady", () => driver.isReady(exec, mode)), () => ({ ready: false }))); },
    ...(driver.isIdle ? { isIdle: async (given: Exec) => (await per("isIdle", given, (exec) => call("its isIdle", () => driver.isIdle!(exec)), () => false)) === true } : {}),
    // Its payload is the bot's (untrusted): a throw is no event, and what it gives is checked event by event.
    translate: (payload) => quietly(() => eventsOf(call("its translate", () => driver.translate(payload))), []),
    ...(driver.dialogs ? { dialogs: {
      ask: (payload: unknown) => quietly(() => dialogOf(call("its dialogs' ask", () => driver.dialogs!.ask(payload))), undefined),
      answer: (payload: unknown, answer: Parameters<NonNullable<HarnessDriver["dialogs"]>["answer"]>[1]) => call("its dialogs' answer", () => driver.dialogs!.answer(payload, answer)),
    } } : {}),
    // Never a throw: what came of it, decided from its record (a refusal before anything was typed keeps the messages
    // queued; anything typed is never typed again).
    send: (given, text, canSubmit, wait) => writing("send", given,
      async (record) => sendDecided(await answer(() => call("its send", () => driver.send(record.exec, text, canSubmit, wait)), sendResultOf), record),
      (record, why) => sendCut(record, cutWords(why)),
      // No longer wanted: it may wait (for its agent to be idle) while its caller says so, else not submit at all.
      () => (wait ? !wait.canWait() : !canSubmit())),
    ...(driver.interrupt ? { interrupt: (given: Exec, still?: () => boolean) => writing("interrupt", given,
      async (record) => interruptDecided(await answer(() => call("its interrupt", () => driver.interrupt!(record.exec, still)), interruptOf), record),
      (record) => interruptCut(record), still && (() => !still())) } : {}),
    async dialogVisible(given) { const seen = await per("dialogVisible", given, (exec) => call("its dialogVisible", () => driver.dialogVisible(exec)), () => undefined); return seen === true ? true : seen === false ? false : undefined; },
    ...(driver.screenDialog ? { screenDialog: {
      read: async (given: Exec) => screenDialogOf(await per("screen dialog's read", given, (exec) => call("its screen dialog's read", () => driver.screenDialog!.read(exec)), () => undefined)),
      choose: (given: Exec, dialog: Parameters<NonNullable<HarnessDriver["screenDialog"]>["choose"]>[1], key: string, still?: () => boolean) => writing("screen dialog's choose", given,
        async (record) => choiceDecided(await answer(() => call("its screen dialog's choose", () => driver.screenDialog!.choose(record.exec, dialog, key, still)), screenChoiceOf), record),
        (record) => choiceDecided(undefined, record), still && (() => !still())),
    } } : {}),
    ...(driver.listModels ? { listModels: async (given: Exec, key: { provider: string; kind: string; account?: string }): Promise<AgentModel[]> => {
      // From the bot's VM, where the bot can forge it: a picker only, each id one it accepts (checked again at placement).
      const answered = await per("listModels", given, (exec) => call("its listModels", () => driver.listModels!(exec, { ...key })), () => undefined);
      const models = modelsOf(answered, acceptsModel);
      if (!models) throw new HouseholdError(`${described.label} gave no list of models`);
      // A list none of whose models passed is no catalog: never one to replace what the picker had (a cached one).
      if (models.length === 0 && Array.isArray(answered) && answered.length > 0) throw new HouseholdError(`${described.label} gave a list of models none of which Household could read`);
      return models;
    } } : {}),
  };
  // What its driver sets, asked now with every way a launch differs (its own checks aside): a name its manifest doesn't
  // list is a fixed property of its code, like a describe problem, and fails its activation (p6-design.md A.2.4).
  const listed = new Set(manifest.envNames);
  for (const context of probeContexts(adapter)) {
    let names: string[];
    try { names = Object.keys(envSnapshot(call("its env", () => driver.env(context))) ?? {}); } catch { continue; /* that context it can't make: the launch says */ }
    const unlisted = names.find((name) => !listed.has(name));
    if (unlisted) throw new HouseholdError(`its harness ${described.name}: its env sets ${unlisted}, which its manifest doesn't list (provides.harnesses[].envNames)`);
  }
  return adapter;
}
