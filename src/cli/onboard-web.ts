import type { DashboardLink } from "../app/daemon";
import { HouseholdError } from "../core/errors";

/** What `house onboard` (in the browser) needs: a running Household, its sign-in link, and a browser to open it in. */
export interface WebOnboardDeps {
  /** A Household that answers: the running one (nothing said), else one started in the background ("Starting Household…"). */
  ensureDaemon(): Promise<void>;
  /** The running Household's one-time sign-in link (`house dashboard`'s); undefined when it does not answer. */
  link(): Promise<DashboardLink | undefined>;
  /** Whether a workspace is set up already: the dashboard's home then, its setup otherwise. */
  setUp(): Promise<boolean>;
  /** Whether a browser here can show what it opens (`canOpenBrowser`). */
  canOpen: boolean;
  /** Opens `url` in the default browser; false when that failed. */
  open(url: string): Promise<boolean>;
  say(text: string): void;
}

/** What to run instead when the browser is no way to set up. */
const IN_TERMINAL = "house onboard --cli";

/**
 * `house onboard`: Household running (started in the background when it is not), then the web admin opened with a
 * one-time sign-in link, on its setup when nothing is set up yet and on its home page otherwise. With no browser to
 * open it in (no display, an SSH session, the opener failed), the link is printed, and the terminal's setup named.
 */
export async function onboardInBrowser(deps: WebOnboardDeps): Promise<void> {
  await deps.ensureDaemon();
  const link = await deps.link();
  if (!link) throw new HouseholdError(`Household did not answer: check \`house status\`, or set up in the terminal: ${IN_TERMINAL}`);
  if ("off" in link) throw new HouseholdError(`the web admin is off (${link.off}): set up in the terminal instead: ${IN_TERMINAL}`);
  const url = new URL(link.url);
  const setUp = await deps.setUp();
  // The sign-in link lands on setup: `/login` sends a browser on to `/setup`, and nowhere it is not allowed to.
  if (!setUp) url.searchParams.set("next", "/setup");
  if (deps.canOpen && (await deps.open(url.href))) return deps.say(setUp ? "✓ Opened the dashboard in your browser" : "✓ Opened Household's setup in your browser");
  deps.say(`Open this in a browser on this computer (it works once, for 60 s):\n  ${url.href}`);
  deps.say(`Or set up in the terminal: ${IN_TERMINAL}`);
}

/**
 * Whether a browser opened here would be seen by whoever runs the command: not over SSH (it would open on the remote
 * machine's screen, or nowhere), and on Linux only with a display.
 */
export function canOpenBrowser(env: Record<string, string | undefined>, platform: string): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  if (platform === "darwin") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}
