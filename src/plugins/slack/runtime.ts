import type { Cancel, PluginLib } from "../../plugin-api/index.ts";
import type { SlackTransport } from "./transport.ts";

/**
 * What Slack's code is given of Household (its plugin's ctx, narrowed): core's lib (errors, words, place keys), Slack
 * reached only through `ctx.net` (its Web API, its files and Socket Mode, to the hosts the manifest declares, screened
 * and pinned by Household), timers bound to the activation, the log, Household's key-value records (`slack.*`, kept as
 * they always were), and redaction.
 */
export interface SlackRuntime {
  lib: PluginLib;
  /** `ctx.net.fetch` and `ctx.net.socket`, as the client takes them. */
  transport: SlackTransport;
  /** Waits `ms`, or less once `signal` aborts (at once if it has); never rejects. */
  pause(ms: number, signal?: AbortSignal): Promise<void>;
  /**
   * `fn` after `ms` (`ctx.timers.timeout`), or every `ms` (`interval`): the cancel. Once the activation has ended no timer
   * is set, and undefined says so (what waits on it lets go at once).
   */
  timeout(fn: () => void, ms: number): Cancel | undefined;
  interval(fn: () => void, ms: number): Cancel | undefined;
  log: { info(message: string): void; error(message: string): void };
  /** What must survive restarts: each chat's threads, its cards and reactions, each bot's events seen. */
  state: SlackState;
  /** Keeps a value (a Socket Mode ticket) out of every line Household writes (`ctx.secrets.mark`), by its slot. */
  mark(slot: string, value: string): void;
}

/** What must survive restarts (Household's key-value records, `slack.*`). */
export interface SlackState {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}
