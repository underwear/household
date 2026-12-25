import type { LoginStatus } from "../app/onboarding";
import type { DeviceLoginView } from "../app/web-views";
import { holdUnlessDaemon } from "../app/backup-guard";
import { HouseholdError } from "../core/errors";
import { callControl } from "../infra/control-socket";
import type { Paths } from "../infra/paths";
import { api } from "./commands";

/** Codex gives a device sign-in up after 15 minutes: asked a little longer, then let go. */
const LOGIN_WAIT_MS = 16 * 60_000;

/**
 * Key `name` signed in to ChatGPT at the terminal (`house key codex`, `house onboard`). Each refresh of a ChatGPT store
 * rotates its refresh token, so only one process may touch the stores: with a daemon running, its own routes do it all
 * (the web's: `/api/onboarding/codex/login*`), and nothing runs Codex here; with none, `offline` does it here (today's
 * path, an expired store refreshed in this process), holding the daemon's lock so that no daemon starts meanwhile. A
 * daemon started afterwards reads the stores as they are then.
 */
export async function signInChatGpt(paths: Paths, name: string, { note, say, offline, pollMs = 2000 }: {
  note?: string;
  say: (line: string) => void;
  offline: () => Promise<void>;
  pollMs?: number;
}): Promise<void> {
  if (await callControl(paths.socket, "/status") !== undefined) return throughDaemon(paths, name, note, say, pollMs);
  const held = await holdUnlessDaemon(paths.stateDir, "signin");
  if (held === "daemon") throw new HouseholdError("Household is starting: run this again once it is up");
  try { await offline(); } finally { held.release(); }
}

async function throughDaemon(paths: Paths, name: string, note: string | undefined, say: (line: string) => void, pollMs: number): Promise<void> {
  const { id, url, code } = await api<DeviceLoginView>(paths, "POST", "/api/onboarding/codex/login", { name, ...(note === undefined ? {} : { note }) });
  const login = `/api/onboarding/codex/login/${encodeURIComponent(id)}`;
  say(`Starting a new ChatGPT sign-in for Household subscription '${name}' (Household is running, so it signs in anew, as on the web); this login is stored with Household and included in its backups.`);
  say(`Open ${url} on any device, sign in, and enter the code ${code} (within 15 minutes).`);
  // Ctrl-C ends the sign-in in the daemon too: nothing is left waiting there.
  const cancel = () => { void api(paths, "DELETE", login).catch(() => undefined).finally(() => process.exit(130)); };
  process.once("SIGINT", cancel);
  try {
    for (const deadline = Date.now() + LOGIN_WAIT_MS; ;) {
      const state = await api<LoginStatus>(paths, "GET", login);
      if (state.status === "done") break;
      if (state.status === "failed") throw new HouseholdError(state.error);
      if (Date.now() > deadline) {
        await api(paths, "DELETE", login).catch(() => undefined);
        throw new HouseholdError("the ChatGPT sign-in did not finish in time; no key was saved");
      }
      await Bun.sleep(pollMs);
    }
  } finally {
    process.off("SIGINT", cancel);
  }
  say(`subscription '${name}' connected; dedicated credentials stay with Household`);
}
