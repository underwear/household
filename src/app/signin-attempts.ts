import { randomUUID } from "node:crypto";
import type { CodeSignin, PendingSignin, SigninAccount, SigninPhase, SigninProgress } from "../core/credential-source";
import { HouseholdError } from "../core/errors";
import { PluginFailure } from "./plugin-host";
import type { AgentKey } from "../core/keys";
import { assertName } from "../core/names";
import type { KeySigninAttempt } from "../core/plugin";
import { checkSignin, codeProblem, markerValue, namesFacts, pinnedLink, SIGNIN_REFUSED_WORDS, SigninFlowRefused, signinFlowCode, signinMarker, type SigninFlowCode, type SigninResultIn } from "../core/signin-facts";
import type { SigninCommits, Origin } from "./signin-commits";
import type { Fence, SigninFences } from "./signin-fences";
import type { SigninKeys, SigninStoreDef } from "./signin-keys";
import type { SigninSaves } from "./signin-saves";

/*
 * Sign-in attempts of a plugin's key source (p68-design.md §3.4, A2, O1, O3): one per key at a time, across sources
 * (its name's `attempt` fence). `begin` takes the fence synchronously, records where the key stands (absent, or present
 * with its marker), reserves the key's lease slot (a dispatched renewal finishes first: phase `renewal`), and asks the
 * plugin's flow for its prompt, whose one link is checked by its pin. `finish` checks the code's shape, marks it secret,
 * hands it to the flow once, and checks its answer (C0, H1, H4) before anything changes: a result of another account
 * for a present key is refused there, its old sign-in untouched. Then a host-owned save (`SigninSaves`): for a present
 * key the reset (the point of no return), then the add into the signed-out key; for an absent one the add. Before the
 * point of no return cancel, replacement, stop, disable, source failure and the time limit end the attempt; from it,
 * it is too late. Nothing here logs what a flow, a VM or the person typed.
 */

/** How long a sign-in waits for its code. */
const WAIT_MS = 10 * 60_000;
/** The longest an attempt may take before its save, from its begin (a start or a finish that never answers: M7). */
const ATTEMPT_MS = 30 * 60_000;
/** How long a retired attempt id is kept (a POST still on its way with it never starts it). */
const RETIRED_MS = 20 * 60_000;

const NOT_FINISHED = "the sign-in did not finish; nothing was saved";
/** A flow's refusal in its fixed code: core says it in its own words. */
const REFUSED_CODES: Readonly<Record<SigninFlowCode, string>> = {
  "code-rejected": "the code was not accepted: start the sign-in again and copy the code once more",
  expired: "the sign-in took too long and expired: start it again",
  "login-failed": "the sign-in could not be started: try again in a moment",
  unfinished: NOT_FINISHED,
};

/**
 * What a flow call failed with, said in core's words only (§2.3, H1): its classified code's; core's own refusal (its
 * plugin off, Household stopping) as said; anything else "did not finish". A plugin's own text never passes.
 */
export function flowWords(error: unknown): string {
  if (error instanceof SigninFlowRefused) return REFUSED_CODES[error.code];
  if (error && typeof error === "object" && !(error instanceof HouseholdError)) return REFUSED_CODES[signinFlowCode(error)];
  return error instanceof HouseholdError && !(error instanceof PluginFailure) ? error.message : NOT_FINISHED;
}

/** The plugin's code flow as core calls it (each call made as its code, caught and classified there). */
export interface CodeFlowCall {
  start(attempt: KeySigninAttempt, progress: (phase: SigninPhase) => void): Promise<{ prompt: unknown }>;
  finish(attempt: KeySigninAttempt, code: string): Promise<SigninResultIn>;
}

export interface SigninAttemptsDeps {
  def: SigninStoreDef;
  /** The source's flow now (its plugin on and its contribution given), or why there is none. */
  flow(): CodeFlowCall | { off: string };
  keys: SigninKeys;
  fences: SigninFences;
  commits: SigninCommits;
  saves: SigninSaves;
  /** Why no sign-in of the source may start now (its store unavailable this run), or undefined. */
  unavailable?(): string | undefined;
  /** Key `key` as household.yaml was last read (where the attempt begins). */
  keyNow(key: string): Pick<AgentKey, "name" | "provider" | "value"> | undefined;
  /** What a result may not echo besides its own code: known tokens, every marker's prefix. */
  echo(): { secrets: readonly string[]; prefixes: readonly string[] };
  /** The code marked secret (redacted from every line from now on). */
  secret(code: string): void;
  /** The key saved: the full reload that mints its life (C4), retried with backoff by its caller. */
  saved(key: string): Promise<void>;
  now?(): number;
}

interface Attempt {
  id: string;
  key: string;
  fence: Fence;
  origin: Origin;
  controller: AbortController;
  state: "starting" | "waiting" | "finishing" | "saving" | "ended";
  startedAt: number;
  progress?: SigninProgress;
  url?: string;
  release?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  /** Its absolute deadline before saving (`ATTEMPT_MS`). */
  deadline?: ReturnType<typeof setTimeout>;
  starting?: Promise<PendingSignin>;
}

export class SigninAttempts implements CodeSignin {
  private readonly attempts = new Map<string, Attempt>();
  private readonly retired = new Map<string, number>();
  private closed = false;

  constructor(private readonly deps: SigninAttemptsDeps) {}

  private get facts() { return this.deps.def.facts; }
  private now(): number { return this.deps.now?.() ?? Date.now(); }

  private ofKey(key: string): Attempt | undefined {
    return [...this.attempts.values()].find((attempt) => attempt.key === key && attempt.state !== "ended");
  }

  /**
   * Key `key`'s sign-in begun (`attempt`: the caller's own id, so it can be cancelled before its link exists): its link.
   * A start under way of that key is joined; one waiting for its code is replaced.
   */
  start(key: string, attemptId?: string): Promise<PendingSignin> {
    assertName("key", key);
    if (this.closed) return Promise.reject(new HouseholdError("Household is stopping: sign in once it has started again"));
    const unavailable = this.deps.unavailable?.();
    if (unavailable) return Promise.reject(new HouseholdError(unavailable));
    this.prune();
    if (attemptId !== undefined && (!/^[A-Za-z0-9-]{8,64}$/.test(attemptId) || this.attempts.has(attemptId) || this.retired.has(attemptId))) return Promise.reject(new HouseholdError("that sign-in was started or cancelled already: start a new one"));
    const under = this.ofKey(key);
    if (under?.state === "starting" && under.starting && attemptId === undefined) return under.starting;
    if (under && (under.state === "starting" || under.state === "waiting")) this.end(under);
    const present = this.deps.keyNow(key);
    let origin: Origin = { present: false };
    if (present) {
      if (!namesFacts(this.facts, present) || signinMarker(this.facts).account(present.value) === undefined) return Promise.reject(new HouseholdError(`key '${key}' is not a ${this.facts.service} sign-in: sign in under another name`));
      origin = { present: true, marker: present.value };
    }
    const id = attemptId ?? randomUUID();
    const controller = new AbortController();
    const attempt = { id, key, origin, controller, state: "starting", startedAt: this.now() } as Attempt;
    const fence = this.deps.fences.take(key, "attempt", { source: this.facts.id, ended: () => this.end(attempt) });
    if ("refused" in fence) return Promise.reject(new HouseholdError(fence.refused));
    attempt.fence = fence;
    this.attempts.set(id, attempt);
    attempt.deadline = setTimeout(() => { if (attempt.state !== "saving") this.end(attempt); }, ATTEMPT_MS);
    attempt.deadline.unref?.();
    attempt.starting = this.begin(attempt);
    return attempt.starting;
  }

  private async begin(attempt: Attempt): Promise<PendingSignin> {
    const phase = (next: SigninPhase) => {
      if (attempt.state !== "starting" || attempt.progress?.phase === next) return;
      attempt.progress = { phase: next, since: this.now(), startedAt: attempt.progress?.startedAt ?? attempt.startedAt };
    };
    try {
      const flow = this.deps.flow();
      if ("off" in flow) throw new HouseholdError(flow.off);
      const release = await this.deps.keys.reserve(this.facts.id, attempt.key, attempt.id, attempt.controller.signal, () => phase("renewal"));
      // Ended while it waited (a cancel in the same turn, say): its reservation goes at once, never left behind (M7).
      if (attempt.state === "ended") { release(); throw new HouseholdError("this sign-in was cancelled or replaced before it started; start again if you still want it"); }
      attempt.release = release;
      if (attempt.state !== "starting") throw new HouseholdError("this sign-in was cancelled or replaced before it started; start again if you still want it");
      const given = await flow.start(this.handed(attempt), phase);
      if (attempt.state !== "starting") throw new HouseholdError("this sign-in was cancelled or replaced before it started; start again if you still want it");
      const link = pinnedLink(this.facts, given?.prompt);
      if ("problem" in link) throw new HouseholdError(`${link.problem}: nothing was saved; try again`);
      attempt.url = link.url;
      attempt.state = "waiting";
      delete attempt.progress;
      attempt.timer = setTimeout(() => this.end(attempt), WAIT_MS);
      attempt.timer.unref?.();
      return { id: attempt.id, key: attempt.key, url: link.url, startedAt: attempt.startedAt };
    } catch (error) {
      this.end(attempt);
      throw new HouseholdError(flowWords(error));
    }
  }

  /** What the plugin's flow is handed of an attempt (frozen; its signal aborts at its end). */
  private handed(attempt: Attempt): KeySigninAttempt {
    return Object.freeze({ id: attempt.id, key: attempt.key, signal: attempt.controller.signal });
  }

  /**
   * The person's code for sign-in `id`: checked, handed to the flow once, its answer checked (C0), then saved by a
   * host-owned save (reset first for a present key). Its account as the owner sees it.
   */
  async finish(id: string, code: string): Promise<SigninAccount> {
    const attempt = this.attempts.get(id);
    if (!attempt || attempt.state === "ended") throw new HouseholdError("no such sign-in (it ended, or Household restarted): start again");
    if (attempt.state !== "waiting") throw new HouseholdError(`the sign-in of key '${attempt.key}' is already finishing`);
    const problem = codeProblem(this.facts, code);
    if (problem) throw new HouseholdError(problem);
    const typed = code.trim();
    try { this.deps.secret(typed); } catch { /* the redaction's failure: the code is still never logged here */ }
    attempt.state = "finishing";
    clearTimeout(attempt.timer);
    const flow = this.deps.flow();
    let given: SigninResultIn;
    try {
      if ("off" in flow) throw new HouseholdError(flow.off);
      given = await flow.finish(this.handed(attempt), typed);
    } catch (error) {
      this.end(attempt);
      throw new HouseholdError(flowWords(error));
    }
    if (attempt.state !== "finishing") throw new HouseholdError("this sign-in was cancelled before it was saved; start again if you still want it");
    // What it answered is read once here; an answer whose reading throws ends the attempt (m4): fence and slot let go.
    let checked: ReturnType<typeof checkSignin>;
    try {
      const echo = this.deps.echo();
      checked = checkSignin(this.facts, given, { code: typed, secrets: echo.secrets, prefixes: echo.prefixes });
    } catch { this.end(attempt); throw new HouseholdError(NOT_FINISHED); }
    if ("refused" in checked) { this.end(attempt); throw new HouseholdError(SIGNIN_REFUSED_WORDS[checked.refused]); }
    const origin = attempt.origin;
    if (origin.present && origin.marker !== markerValue(this.facts, checked.account)) {
      this.end(attempt);
      // A5: a key stays with the one account (organization) it was signed in to; another is refused before any reset.
      throw new HouseholdError(`that ${this.facts.service} sign-in is of another account than key '${attempt.key}' (a key stays with the one account it was first signed in to, its organization): nothing changed, and its sign-in still works. To use the other account, sign it in under another key name, or remove key '${attempt.key}' first`);
    }
    attempt.state = "saving";
    clearTimeout(attempt.deadline);
    const def = this.deps.def;
    try {
      await this.deps.saves.run(async (op) => {
        // From here a removal or another sign-in of the name is refused ("still being saved"), never ends this one.
        this.deps.fences.move(attempt.fence, origin.present ? "resetting" : "saving");
        if (origin.present) await this.deps.commits.reset(op, def, attempt.key, attempt.fence, origin);
        await this.deps.commits.commit(op, def, attempt.key, checked, attempt.fence, origin);
      });
    } catch (error) {
      this.end(attempt);
      // Whatever it changed (a reset that failed, an undo after an install's exception) is reconciled by a reload (M3).
      void this.deps.saved(attempt.key).catch(() => undefined);
      throw error instanceof HouseholdError ? error : new HouseholdError(`the sign-in of key '${attempt.key}' may or may not be saved: if it shows signed out, sign in again`);
    }
    this.end(attempt);
    await this.deps.saved(attempt.key).catch(() => undefined);
    return this.account(checked.account, checked.files[this.facts.meta.file]);
  }

  /** The account as the owner sees it, from the safe projection kept (§2.3): fields that passed C0 only. */
  private account(account: string, meta: string | undefined): SigninAccount {
    let parsed: Record<string, unknown> = {};
    try { parsed = JSON.parse(meta ?? "{}") as Record<string, unknown>; } catch { parsed = {}; }
    const field = (name: string | undefined) => (name !== undefined && typeof parsed[name] === "string" ? parsed[name] : undefined);
    const email = field(this.facts.meta.email), orgName = field(this.facts.meta.orgName);
    return { orgId: account, ...(email ? { email } : {}), ...(orgName ? { orgName } : {}) };
  }

  /** Ends sign-in `id`, unless it is saving (too late). An id not seen yet is remembered: its start never runs. */
  async cancel(id: string): Promise<void> {
    const attempt = this.attempts.get(id);
    if (!attempt) { this.retire(id); return; }
    if (attempt.state !== "saving") this.end(attempt);
  }

  /**
   * Ends sign-in `id` of key `key` only (M6): one of another key is left alone, one saving is too late (said), one not
   * seen yet is remembered so its start never runs.
   */
  cancelFor(key: string, id: string): { tooLate: boolean } {
    const attempt = this.attempts.get(id);
    if (!attempt) { if (!this.retired.has(id)) this.retire(id); return { tooLate: false }; }
    if (attempt.key !== key) return { tooLate: false };
    if (attempt.state === "saving") return { tooLate: true };
    this.end(attempt);
    return { tooLate: false };
  }

  async cancelKey(key: string): Promise<void> {
    this.cancelKeyFor(key);
  }

  /** Ends key `key`'s sign-in under way, unless it saves: too late then, said (round 3 #9). */
  cancelKeyFor(key: string): { tooLate: boolean } {
    const attempt = this.ofKey(key);
    if (attempt?.state === "saving") return { tooLate: true };
    if (attempt) this.end(attempt);
    return { tooLate: false };
  }

  waitingFor(key: string): PendingSignin | undefined {
    const attempt = this.ofKey(key);
    return attempt?.state === "waiting" && attempt.url ? { id: attempt.id, key, url: attempt.url, startedAt: attempt.startedAt } : undefined;
  }

  progress(key: string): SigninProgress | undefined {
    const attempt = this.ofKey(key);
    return attempt?.state === "starting" ? attempt.progress ?? { phase: "queued", since: attempt.startedAt, startedAt: attempt.startedAt } : undefined;
  }

  /** Whether a save is under way (the stop counts saves through `SigninSaves`; this says so for status). */
  saving(): boolean { return [...this.attempts.values()].some((attempt) => attempt.state === "saving"); }

  /** Every attempt not saving ends (its plugin's run ended, a source failure, Household stopping: `stop`). */
  endAll(stop = false): void {
    if (stop) this.closed = true;
    for (const attempt of [...this.attempts.values()]) if (attempt.state !== "saving") this.end(attempt);
  }

  /** Attempt `attempt` over: its flow's signal aborted, its slot and fence let go, its id retired. */
  private end(attempt: Attempt): void {
    if (attempt.state === "ended") return;
    attempt.state = "ended";
    clearTimeout(attempt.timer);
    clearTimeout(attempt.deadline);
    attempt.controller.abort();
    try { attempt.release?.(); } catch { /* released as far as it can be */ }
    if (attempt.fence && attempt.fence.kind !== "stuck") this.deps.fences.release(attempt.fence);
    this.attempts.delete(attempt.id);
    this.retire(attempt.id);
  }

  private retire(id: string): void {
    this.prune();
    if (this.retired.size < 4096) this.retired.set(id, this.now());
  }

  private prune(): void {
    const old = this.now() - RETIRED_MS;
    for (const [id, at] of this.retired) { if (at >= old) break; this.retired.delete(id); }
  }
}
