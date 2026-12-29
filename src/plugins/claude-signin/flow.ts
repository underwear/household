import type { CodeFlow, KeySigninAttempt, PluginContext, PluginUtilityVm, SigninStartPhase } from "../../plugin-api/index.ts";
import { credentialsFile, knownPlan, LINK, metaFile, parseCredentials, parseStatus } from "./facts.ts";

/*
 * A Claude sign-in (p68-design.md §2.3): Claude Code's own login in a throwaway VM of its harness's image, the link it
 * prints handed to core (which checks it against its pin), the code typed back into it, and what it saved read back:
 * the credentials and whose they are. Household never speaks OAuth. Every failure is said by a fixed code
 * (`signinRefused`): core classifies a throw inside its call and says nothing of what it held.
 */

/** Where the VM's entrypoint started Claude Code's login (`HOUSEHOLD_UTILITY=signin`: its tmux outlives any one command). */
const SESSION = "signin";
/** Where that login saves (the entrypoint's `CLAUDE_CONFIG_DIR`). */
const CONFIG = "/home/agent/.household-signin";

/** A failure core says in its own words: `code-rejected`, `expired`, `login-failed`, else `unfinished`. */
export class SigninRefused extends Error {
  constructor(readonly signinRefused: "code-rejected" | "expired" | "login-failed" | "unfinished") { super(signinRefused); }
}

/** How often a pane or a file is looked at, and how many times, before the login is given up. */
export interface Poll { tries: number; everyMs: number }
const POLL: Poll = { tries: 60, everyMs: 500 };

/**
 * The link a pane shows, alone (core checks it against its pin): only when the pane holds exactly one link of any kind,
 * so a second one is never dropped on the way to core's check (it waits, then the attempt ends).
 */
export function linkOf(pane: string): string | undefined {
  const links = pane.match(/https?:\/\/[^\s"'<>]+/g) ?? [];
  return links.length === 1 ? LINK.exec(links[0]!)?.[0] : undefined;
}

/** Claude sign-ins: one VM per attempt, closed at its end (its signal), once the code is in, or when it fails. */
export class ClaudeSigninFlow implements CodeFlow {
  private readonly vms = new Map<string, PluginUtilityVm>();

  constructor(private readonly ctx: Pick<PluginContext, "agents" | "timers"> & Partial<Pick<PluginContext, "secrets">>, private readonly source: string, private readonly poll: Poll = POLL) {}

  async start(attempt: KeySigninAttempt, progress: (phase: SigninStartPhase) => void): Promise<{ prompt: string }> {
    const agents = this.ctx.agents;
    if (!agents) throw new SigninRefused("unfinished");
    // Core's refusal of the VM (Household starting, the plugin turned off) goes through as it is: core says it in its words.
    // The attempt's end (cancelled, replaced, timed out) gives up its VM's wait for a place, its image and its boot.
    const vm = await agents.utility(this.source, "signin", progress, attempt.signal);
    const close = () => { this.vms.delete(attempt.id); void vm.close().catch(() => {}); };
    if (attempt.signal.aborted) { close(); throw new SigninRefused("unfinished"); }
    attempt.signal.addEventListener("abort", close, { once: true });
    this.vms.set(attempt.id, vm);
    try {
      progress("login");
      for (let i = 0; i < this.poll.tries; i++) {
        const pane = await vm.exec(["tmux", "capture-pane", "-p", "-J", "-t", SESSION]);
        const link = pane.ok ? linkOf(pane.output) : undefined;
        if (link) return { prompt: link };
        await this.ctx.timers.sleep(this.poll.everyMs, attempt.signal);
      }
    } catch {
      close();
      throw new SigninRefused("unfinished");
    }
    close();
    throw new SigninRefused("unfinished");
  }

  /** Types the code into the waiting login, then reads what Claude Code saved and whose it is; the VM goes either way. */
  async finish(attempt: KeySigninAttempt, code: string): Promise<{ files: Record<string, string>; account: string; plan?: string }> {
    const vm = this.vms.get(attempt.id);
    if (!vm) throw new SigninRefused("expired");
    this.vms.delete(attempt.id);
    try {
      if (!(await vm.exec(["tmux", "send-keys", "-t", SESSION, "-l", code.trim()])).ok || !(await vm.exec(["tmux", "send-keys", "-t", SESSION, "Enter"])).ok) throw new SigninRefused("unfinished");
      for (let i = 0; i < this.poll.tries; i++) {
        await this.ctx.timers.sleep(this.poll.everyMs, attempt.signal);
        const saved = await vm.exec(["cat", `${CONFIG}/.credentials.json`]);
        if (saved.ok && saved.output.trim()) {
          const credentials = parseCredentials(saved.output);
          if (!credentials) throw new SigninRefused("login-failed");
          // Its tokens marked for the log's redaction at once (an attempt's slots), before anything else can fail.
          try {
            this.ctx.secrets?.mark(`attempt:${attempt.id}:access`, credentials.accessToken, credentials.expiresAt);
            this.ctx.secrets?.mark(`attempt:${attempt.id}:refresh`, credentials.refreshToken);
          } catch { /* a mark never fails */ }
          const status = await vm.exec(["env", `CLAUDE_CONFIG_DIR=${CONFIG}`, "claude", "auth", "status"], undefined, 30_000);
          const account = status.ok ? parseStatus(status.output) : undefined;
          // Signed in, but not to a claude.ai account (an API key or a Console login): not a sign-in it keeps.
          if (!account) throw new SigninRefused("login-failed");
          const plan = knownPlan(account.subscriptionType ?? credentials.subscriptionType);
          return {
            files: { "credentials.json": credentialsFile(credentials), "account.json": metaFile({ ...account, ...(plan === undefined ? {} : { subscriptionType: plan }) }) },
            account: account.orgId,
            ...(plan === undefined ? {} : { plan }),
          };
        }
        const pane = await vm.exec(["tmux", "capture-pane", "-p", "-J", "-t", SESSION]);
        if (pane.ok && /(?:Login failed|OAuth error|Invalid code|failed)/i.test(pane.output)) throw new SigninRefused("code-rejected");
        if (!pane.ok && !saved.ok) break; // the session ended without saving
      }
      throw new SigninRefused("unfinished");
    } finally {
      // The VM is done once Claude Code has the tokens (or has failed): it goes now.
      await vm.close().catch(() => {});
    }
  }

  /** Every VM of an attempt still open closed (the activation is ending). */
  closeAll(): void {
    for (const vm of this.vms.values()) void vm.close().catch(() => {});
    this.vms.clear();
  }
}
