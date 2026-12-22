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

/**
 * `house onboard`'s watch of a new bot while a daemon runs: the daemon's own setup wait (`/api/onboarding/telegram`,
 * the web setup's), under its one reservation per bot, so the CLI never reads the bot beside a list of its groups or
 * another wait. What it finds is said as it comes (asked every `everyMs`); the wait ends when it does, and is ended
 * when the CLI stops looking (`signal`).
 */
export function daemonWatch(paths: Paths, everyMs = 1000): WatchBot {
  return async (token, { signal, onContact, onGroup, house, kind }) => {
    if (!house || !kind) throw new HouseholdError("the daemon watches a bot for a workspace's channel: say which");
    const { id } = await api<{ id: string }>(paths, "POST", "/api/onboarding/telegram", { house, kind, token });
    const path = `/api/onboarding/telegram/${encodeURIComponent(id)}`;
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
      await api(paths, "DELETE", path).catch(() => undefined);
    }
  };
}
