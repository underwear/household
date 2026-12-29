import type { DeviceFlow, KeySigninAttempt, PluginContext, PluginUtilityVm, SigninStartPhase } from "../../plugin-api/index.ts";
import { devicePrompt, knownPlan, LOGIN_FOLDER, LOGIN_LOG, loginDriver, publishable, storeOf, storeTokens } from "./facts.ts";

/*
 * A ChatGPT device sign-in (p68-design.md §5, P6.4b): Codex's own `login --device-auth` in a throwaway VM of its
 * harness's image, in one long exec (the device code lives 15 minutes), its output going to a log in the VM that is
 * read, bounded, until it shows the device page and its code. Only those two go to core, which checks the page against
 * its pin and the code against its pattern before either is shown; anything else Codex printed (another link, a second
 * code) refuses the start. Once Codex exits 0 the store it wrote is read back and handed to core, which checks it
 * before anything is saved. Household never speaks OAuth. Every failure is said by a fixed code (`signinRefused`).
 */

/** How long the login's exec may run: past the device code's 15 minutes, inside the VM's 20. */
export const LOGIN_EXEC_MS = 16 * 60_000;

/** A failure core says in its own words: `expired`, `login-failed`, else `unfinished`. */
export class SigninRefused extends Error {
  constructor(readonly signinRefused: "code-rejected" | "expired" | "login-failed" | "unfinished") { super(signinRefused); }
}

/** How long Codex has to show its prompt, and how often its log is read meanwhile. */
export interface Poll { promptMs: number; everyMs: number }
const POLL: Poll = { promptMs: 30_000, everyMs: 500 };

/** One device sign-in under way: its VM, and its login's exit (true: Codex saved a sign-in). */
interface Run { vm: PluginUtilityVm; exited: Promise<boolean> }

/** ChatGPT device sign-ins: one VM per attempt, closed at its end (its signal), once its store is read, or when it fails. */
export class ChatgptDeviceFlow implements DeviceFlow {
  private readonly runs = new Map<string, Run>();

  constructor(private readonly ctx: Pick<PluginContext, "agents" | "timers"> & Partial<Pick<PluginContext, "secrets">>, private readonly source: string, private readonly poll: Poll = POLL, private readonly now: () => number = Date.now) {}

  /** Codex's device login started in a VM of its own: its page and code once it shows them (within 30 s). */
  async start(attempt: KeySigninAttempt, progress: (phase: SigninStartPhase) => void): Promise<{ url: string; code: string }> {
    const agents = this.ctx.agents;
    if (!agents) throw new SigninRefused("unfinished");
    // Core's refusal of the VM (Household starting, the plugin turned off) goes through as it is: core says it in its words.
    // Raced against the attempt's end (a cancel during the image or the boot ends the start at once): a VM that comes
    // after is closed when it does.
    const launched = agents.utility(this.source, "signin", progress);
    const gone = new Promise<undefined>((resolve) => {
      if (attempt.signal.aborted) resolve(undefined);
      else attempt.signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    const vm = await Promise.race([launched, gone]);
    if (!vm) { void launched.then((late) => late.close()).catch(() => {}); throw new SigninRefused("unfinished"); }
    const close = () => { this.runs.delete(attempt.id); void vm.close().catch(() => {}); };
    if (attempt.signal.aborted) { close(); throw new SigninRefused("unfinished"); }
    attempt.signal.addEventListener("abort", close, { once: true });
    progress("login");
    let ended = false;
    const exited = vm.exec(["bun", "-e", loginDriver(LOGIN_FOLDER, LOGIN_LOG)], undefined, LOGIN_EXEC_MS)
      .then((ran) => ran.ok, () => false)
      .finally(() => { ended = true; });
    this.runs.set(attempt.id, { vm, exited });
    const until = this.now() + this.poll.promptMs;
    try {
      for (;;) {
        if (attempt.signal.aborted) throw new SigninRefused("unfinished");
        const read = await vm.exec(["cat", LOGIN_LOG], undefined, 5_000).catch(() => undefined);
        const prompt = read?.ok ? devicePrompt(read.output) : undefined;
        // A prompt with anything else in it (another link, a second code) is never passed on.
        if (prompt === "refused") throw new SigninRefused("login-failed");
        if (prompt) return prompt;
        if (ended || this.now() >= until) throw new SigninRefused("login-failed");
        await this.ctx.timers.sleep(this.poll.everyMs, attempt.signal).catch(() => {});
      }
    } catch (error) {
      close();
      throw error instanceof SigninRefused ? error : new SigninRefused("unfinished");
    }
  }

  /**
   * Waits for Codex's login to end (the person entered the code, or it gave up after 15 minutes), then reads back the
   * store it saved, bounded: the key's file, its account and plan for core to check. The VM goes either way.
   */
  async finish(attempt: KeySigninAttempt): Promise<{ files: Record<string, string>; account: string; plan?: string }> {
    const run = this.runs.get(attempt.id);
    if (!run) throw new SigninRefused("expired");
    try {
      if (!(await run.exited) || attempt.signal.aborted) throw new SigninRefused("unfinished");
      const saved = await run.vm.exec(["cat", `${LOGIN_FOLDER}/auth.json`], undefined, 10_000).catch(() => undefined);
      const text = saved?.ok && saved.output.length ? saved.output : undefined;
      if (text === undefined) throw new SigninRefused("unfinished");
      const store = storeOf(text);
      // Its tokens marked for the log's redaction before anything else holds them (minor 2): core publishes the access
      // token once it is saved; the refresh and id tokens are this flow's to mark.
      const tokens = storeTokens(text);
      if (tokens) {
        try {
          this.ctx.secrets?.mark(`signin:${attempt.id}:access`, tokens.access, Math.max(tokens.expiresAt, this.now() + 3_600_000));
          this.ctx.secrets?.mark(`signin:${attempt.id}:refresh`, tokens.refresh);
          this.ctx.secrets?.mark(`signin:${attempt.id}:id`, tokens.id);
        } catch { /* a mark never fails */ }
      }
      // A store whose token is already past its use is no sign-in to save (core checks the rest: its shape, its account).
      if (store && !publishable(store, this.now())) throw new SigninRefused("unfinished");
      const plan = knownPlan(store?.plan);
      return { files: { "auth.json": text }, account: store?.accountId ?? "", ...(plan === undefined ? {} : { plan }) };
    } finally {
      this.runs.delete(attempt.id);
      // Its VM is done once Codex has saved (or has failed): it goes now.
      await run.vm.close().catch(() => {});
    }
  }

  /** Every VM of an attempt still open closed (the activation is ending). */
  closeAll(): void {
    for (const run of this.runs.values()) void run.vm.close().catch(() => {});
    this.runs.clear();
  }
}
