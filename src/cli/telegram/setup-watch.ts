import type { ListenStatus } from "../../app/onboarding";
import { HouseholdError } from "../../core/errors";
import type { WatchBot } from "../../core/onboarding";
import type { Paths } from "../../infra/paths";
import { api } from "../commands";

/** Waits `ms`, or less once `signal` aborts. */
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
});

/** How Ctrl-C reaches the watch, and how the CLI exits after it: the process's own, or a test's. */
export interface Interrupts {
  on(run: () => void): void;
  off(run: () => void): void;
  exit(code: number): void;
}

const processInterrupts: Interrupts = {
  on: (run) => void process.on("SIGINT", run),
  off: (run) => void process.off("SIGINT", run),
  exit: (code) => process.exit(code),
};

/**
 * `house onboard`'s watch of a new bot while a daemon runs: the daemon's own setup wait (its messenger plugin's setup,
 * `path(kind)`: `/api/plugins/<id>/setup/watch`, the web setup's), under its one reservation per bot, so the CLI never
 * reads the bot beside a list of its groups or another wait. What it finds is said as it comes (asked every `everyMs`);
 * the wait ends when it does, and is ended when the CLI stops looking (`signal`). Ctrl-C while it waits ends the
 * daemon's wait too (given `cleanupMs` at most), then exits the CLI: the daemon never goes on reading the bot for a CLI
 * that left.
 */
export function daemonWatch(paths: Paths, { path: pathOf, everyMs = 1000, cleanupMs = 2000, interrupts = processInterrupts }: { path: (kind: string) => Promise<string>; everyMs?: number; cleanupMs?: number; interrupts?: Interrupts }): WatchBot {
  return async (token, { signal: given, onContact, onGroup, house, kind, onListen, read }) => {
    if (!house || !kind) throw new HouseholdError("the daemon watches a bot for a workspace's channel: say which");
    const watch = await pathOf(kind);
    const { id } = await api<{ id: string }>(paths, "POST", watch, { house, kind, token, ...(read === false ? { watch: false } : {}) });
    const path = `${watch}/${encodeURIComponent(id)}`;
    // Kept for setup when the watch ends by itself (its id told): the wait is what setup hands the bot over by.
    onListen?.(id);
    const interrupted = new AbortController();
    const signal = AbortSignal.any([given, interrupted.signal]);
    // The daemon's wait ended once, however the watch ends: within `cleanupMs`, answered or not.
    let ended: Promise<unknown> | undefined;
    const end = () => (ended ??= Promise.race([api(paths, "DELETE", path).catch(() => undefined), new Promise((resolve) => setTimeout(resolve, cleanupMs))]));
    const onInterrupt = () => {
      interrupted.abort();
      void end().then(() => interrupts.exit(130));
    };
    interrupts.on(onInterrupt);
    let contact = "", group = "";
    try {
      while (!signal.aborted) {
        const status = await api<ListenStatus>(paths, "GET", path);
        if (status.contact && JSON.stringify(status.contact) !== contact) {
          contact = JSON.stringify(status.contact);
          onContact(status.contact);
        }
        if (status.group && JSON.stringify(status.group) !== group) {
          group = JSON.stringify(status.group);
          onGroup(status.group);
        }
        if (status.status === "ready") return "done";
        if (status.status === "failed") throw new HouseholdError(status.error ?? "the daemon could not watch the bot");
        if (status.status !== "waiting") return "timeout";
        await pause(everyMs, signal);
      }
      return "timeout";
    } finally {
      interrupts.off(onInterrupt);
      // Ended unless setup keeps it (interrupted, or failed: ended either way; the daemon forgets one left, in time).
      if (!onListen || interrupted.signal.aborted) await end();
    }
  };
}
