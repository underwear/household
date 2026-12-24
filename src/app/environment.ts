import type { EnvironmentPhase } from "../core/environment";
import { findHouse } from "../core/household";
import type { ConfigStore } from "../infra/config-store";
import { NotFoundError } from "../infra/config-store";
import type { EnvironmentSetupResult } from "../infra/environment-setup";

/** A narrow view of one pet's saved environment; never includes keys or other config. */
export interface EnvironmentView {
  setup: string | null;
  onStart?: string | null;
  onStartLastRun?: EnvironmentSetupResult | null;
  lastRun: EnvironmentSetupResult | null;
}

export interface RestartNotice { text: string; timeoutMs: number }

export interface PetEnvironment {
  getEnvironment(house: string, pet: string): Promise<EnvironmentView>;
  updateEnvironment(house: string, pet: string, fields: { setup?: string | null; onStart?: string | null }): Promise<EnvironmentView>;
  runEnvironmentSetup(house: string, pet: string, phase?: EnvironmentPhase): Promise<EnvironmentSetupResult>;
  disableEnvironment?(house: string, pet: string, mode?: "now" | "notify"): Promise<void>;
  /** `notice`: in notify mode, what the agent is told and how long it has (a scheduled restart's); the defaults otherwise. */
  restartEnvironment(house: string, pet: string, mode?: "now" | "notify", notice?: RestartNotice): Promise<EnvironmentView>;
  /** A restart of the bot is under way (its harness saving its work first, or its VM restarting). */
  isRestarting?(house: string, pet: string): boolean;
  /**
   * Whether its harness runs now, so that a restart or a stop with notice asks it to save its work first; one known
   * gone (its VM's main job exited) is not asked, and nothing waits for it.
   */
  harnessRunning?(house: string, pet: string): Promise<boolean>;
}

export function petEnvironment(config: ConfigStore, runtime: {
  environmentSetupResult(house: string, pet: string, phase?: EnvironmentPhase): EnvironmentSetupResult | undefined;
  runEnvironmentSetup(house: string, pet: string, setup?: string, phase?: EnvironmentPhase): Promise<EnvironmentSetupResult>;
}, enqueue: <T>(job: () => Promise<T>) => Promise<T>, applied: (house: string, pet: string) => boolean, restart?: (house: string, pet: string, setup?: string, onStart?: string) => Promise<void>, prepareRestart?: (house: string, pet: string, action?: "restart" | "disable", notice?: RestartNotice) => Promise<() => void>, disable?: (house: string, pet: string) => Promise<void>, scriptOwner: (house: string, pet: string) => string = (_house, pet) => pet,
  /** The bot as a restart is asked (its incarnation, D-39): `valid` when the restart runs, after any notice's wait. */
  bindTo: (house: string, pet: string) => { valid(): boolean } = () => ({ valid: () => true }),
  /** Ends a restart notice's wait at once (`Delivery.endNotice`): Restart now or a stop supersede it. */
  endNotice: (house: string, pet: string) => void = () => {}): PetEnvironment {
  const restarting = new Set<string>();
  /**
   * The restarts under way, by bot: in their notice's wait (`notice`: the harness saving its work) or restarting. One
   * waiting on its notice gives way to Restart now (it restarts at once) or a stop (it does not restart: it stops).
   */
  const restarts = new Map<string, { phase: "notice" | "restart"; superseded?: "now" | "stop"; done: Promise<EnvironmentView> }>();
  const saved = async (house: string, pet: string) => {
    const found = findHouse(await config.load(), house)?.pets.find((item) => item.name === scriptOwner(house, pet));
    if (!found) throw new NotFoundError("bot is no longer configured");
    return found.environment;
  };
  /** Every queued or notified environment action runs only for the bot it was asked for (D-39). */
  const replaced = () => new Error("the bot was deleted (or another made under its name) while this waited: nothing was done");
  const view = (house: string, pet: string, scripts?: { setup?: string; onStart?: string }): EnvironmentView => ({ setup: scripts?.setup ?? null, onStart: scripts?.onStart ?? null, lastRun: runtime.environmentSetupResult(house, pet) ?? null, onStartLastRun: runtime.environmentSetupResult(house, pet, "onStart") ?? null });
  return {
    async getEnvironment(house, pet) { return view(house, pet, await saved(house, pet)); },
    updateEnvironment(house, pet, fields) {
      if (scriptOwner(house, pet) !== pet) return Promise.reject(new Error("Sideworkers inherit environment scripts; ask the parent to update them"));
      const asked = bindTo(house, pet);
      return enqueue(async () => {
        if (!asked.valid()) throw replaced();
        const household = await config.updatePetEnvironment(house, pet, fields);
        const setup = findHouse(household, house)!.pets.find((item) => item.name === pet)!.environment;
        return view(house, pet, setup);
      });
    },
    async restartEnvironment(house, pet, mode = "now", notice) {
      const key = `${house}/${pet}`;
      const running = restarts.get(key);
      // Restart now while one waits on its notice: that one restarts at once, and this is it.
      if (running && mode === "now" && running.phase === "notice") {
        running.superseded = "now";
        endNotice(house, pet);
        return running.done;
      }
      if (restarting.has(key)) throw new Error("bot is already restarting");
      restarting.add(key);
      const entry: { phase: "notice" | "restart"; superseded?: "now" | "stop"; done: Promise<EnvironmentView> } = { phase: mode === "notify" ? "notice" : "restart", done: Promise.resolve(view(house, pet)) };
      const asked = bindTo(house, pet);
      const run = async (): Promise<EnvironmentView> => {
        let release: (() => void) | undefined;
        try {
          await saved(house, pet);
          if (!applied(house, pet)) throw new Error("bot is no longer applied");
          if (!restart) throw new Error("VM restart is unavailable");
          // Restart now or a stop asked before the notice's wait began (while the config was read): no wait at all.
          if (mode === "notify" && entry.superseded === undefined) {
            if (!prepareRestart) throw new Error("restart notification is unavailable");
            // Agent tools may need the lifecycle queue while saving; never hold it during the grace period.
            release = await prepareRestart(house, pet, "restart", notice);
          }
          entry.phase = "restart";
          // A stop asked meanwhile: it stops the bot instead; nothing restarts.
          if (entry.superseded === "stop") return view(house, pet, await saved(house, pet));
          return await enqueue(async () => {
            const setup = await saved(house, pet);
            if (!applied(house, pet)) throw new Error("bot is no longer applied");
            if (!asked.valid()) throw replaced();
            await restart(house, pet, setup?.setup, setup?.onStart);
            return view(house, pet, setup);
          });
        } finally {
          release?.();
          restarting.delete(key);
          if (restarts.get(key) === entry) restarts.delete(key);
        }
      };
      restarts.set(key, entry);
      entry.done = run();
      return entry.done;
    },
    isRestarting: (house, pet) => restarts.has(`${house}/${pet}`),
    async disableEnvironment(house, pet, mode = "now") {
      const key = `${house}/${pet}`;
      const running = restarts.get(key);
      // A stop while a restart waits on its notice: that restart gives way (it does not restart), and this stops.
      if (running?.phase === "notice") {
        running.superseded = "stop";
        endNotice(house, pet);
        await running.done.catch(() => undefined);
      }
      if (restarting.has(key)) throw new Error("bot is already stopping or restarting");
      restarting.add(key);
      let release: (() => void) | undefined;
      const asked = bindTo(house, pet);
      try {
        await saved(house, pet);
        if (!disable) throw new Error("VM disable is unavailable");
        if (mode === "notify" && applied(house, pet)) {
          if (!prepareRestart) throw new Error("shutdown notification is unavailable");
          release = await prepareRestart(house, pet, "disable");
        }
        if (!asked.valid()) throw replaced();
        // The disable callback owns its reload queue; never hold it while notifying the agent.
        await disable(house, pet);
      } finally { release?.(); restarting.delete(key); }
    },
    runEnvironmentSetup(house, pet, phase = "setup") {
      const asked = bindTo(house, pet);
      return enqueue(async () => {
        if (!asked.valid()) throw replaced();
        const setup = await saved(house, pet);
        if (!applied(house, pet)) throw new Error("bot is no longer applied");
        return runtime.runEnvironmentSetup(house, pet, setup?.[phase], phase);
      });
    },
  };
}
