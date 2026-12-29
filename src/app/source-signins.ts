import { randomUUID } from "node:crypto";
import type { CodeSignin, CredentialSource, DeviceSignin, SigninAccount, SigninMint, SigninPhase, SigninProgress } from "../core/credential-source";
import { HouseholdError } from "../core/errors";
import { assertName, shownName } from "../core/names";
import { NotFoundError } from "../infra/config-store";
import { noteProblem } from "../infra/config-schema";
import type { SigninSourceView, SourceSigninStateView, SourceSigninView } from "./web-views";

/*
 * Every new sign-in, whichever source makes it and whoever asks (the web's Keys page and setup, `house key signin`,
 * `house onboard`), runs here, in the daemon: the one process that touches a source's stores, so two refreshes of one
 * store never meet (each rotates its refresh token). Sources are found by id; what each flow kind takes (a code typed
 * back, or a device code entered elsewhere) is the same for every source of that kind. Nothing here logs: a sign-in's
 * link, device code or the code typed back never reaches a log.
 */

/** How long a device sign-in nobody asks about any more is kept before it is cancelled. */
const KEPT_MS = 20 * 60_000;

/** A device sign-in's outcome, as its waiting page (or terminal) asks for it; `starting` while its VM comes up. */
export type LoginStatus = { status: "starting" } | { status: "waiting" } | { status: "done"; key: string } | { status: "failed"; error: string };

/** A source and how it makes a new sign-in (`signinFlows`, app/credential-sources.ts). */
export interface SourceFlow {
  source: Pick<CredentialSource, "id" | "service" | "about" | "setup">;
  mint: SigninMint;
  /** Its save's reload is its own (a stored source's: core's save reloads, P6.9): none more here. */
  reloads?: true;
}

/**
 * A device sign-in, from the moment it is asked for (`starting`, its id the caller's own request id when it gave one, so
 * it can be cancelled before its start answers) to its outcome.
 */
interface DeviceEntry { source: string; key: string; state: LoginStatus; cancel: () => boolean; startedAt: number; at: number; progress?: SigninProgress; release?: () => void }

/**
 * How long a retired device sign-in id (cancelled, replaced, finished, or cancelled before its POST came) is kept: past
 * the life of any request still on its way with it (a delayed POST), so it is never started (again) meanwhile.
 */
const RETIRED_KEEP_MS = KEPT_MS;
/**
 * How many retired ids are kept per source and key, and in all. None is forgotten before its time: past either bound a
 * cancel by an id not seen yet is refused (try again), and the ids of sign-ins that really ran are kept regardless.
 */
const RETIRED_PER_KEY = 256;
const RETIRED_MAX = 4096;
/** What a failed device sign-in says when its error is none of Household's own words. */
const NOT_FINISHED = "the sign-in did not finish; no key was saved";

export interface SourceSigninsDeps {
  flows: readonly SourceFlow[];
  /** More flows, read at each use (the plugin sign-in stores', P6.8): after `flows`, never one of the same id. */
  more?(): readonly SourceFlow[];
  /**
   * A device sign-in's hold on its key's name (p68-design.md §3.1, A9): words refuse it (another source's operation holds
   * the name); a function lets it go, called once its sign-in is over however it ended.
   */
  fence?(source: string, key: string): string | (() => void);
  /** The config changed (a device sign-in saved its key): the daemon's reload. A code sign-in's source reloads itself. */
  apply: () => Promise<unknown>;
  now?: () => number;
}

export class SourceSignins {
  private readonly fixed: ReadonlyMap<string, SourceFlow>;
  private readonly devices = new Map<string, DeviceEntry>();
  /**
   * Device sign-in ids no longer usable (M5), by `source/key`, each with when it was retired: a request id once retired,
   * cancelled, or cancelled before its POST came is never started (again) for RETIRED_KEEP_MS (`remember`).
   */
  private readonly retired = new Map<string, Map<string, number>>();
  private retiredCount = 0;
  private readonly now: () => number;
  /** Forgets, now and then, the device sign-ins nobody asks about: one left behind is cancelled. */
  private readonly sweeper: ReturnType<typeof setInterval>;

  constructor(private readonly deps: SourceSigninsDeps) {
    this.fixed = new Map(deps.flows.map((flow) => [flow.source.id, flow]));
    this.now = deps.now ?? Date.now;
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  /** Every flow now: the built-in sources', then the plugin stores'. */
  private get flows(): ReadonlyMap<string, SourceFlow> {
    const more = (() => { try { return this.deps.more?.() ?? []; } catch { return []; } })();
    return more.length ? new Map([...this.fixed, ...more.filter((flow) => !this.fixed.has(flow.source.id)).map((flow) => [flow.source.id, flow] as const)]) : this.fixed;
  }

  /** The sources that make sign-ins, in the registry's order. */
  list(): SigninSourceView[] {
    return [...this.flows.values()].map(({ source, mint }) => ({ id: source.id, service: source.service, flow: mint.kind, about: [...source.about ?? []], ...(source.setup?.help ? { help: source.setup.help } : {}) }));
  }

  /** Whether source `id` makes sign-ins here. */
  has(id: string): boolean {
    return this.flows.has(id);
  }

  /**
   * Starts key `key`'s sign-in through source `id`: its link (and a device sign-in's code). One per key at a time: a
   * code sign-in started again joins the start under way; a device sign-in started again replaces the one waiting.
   */
  async start(id: string, key: string, note?: string, attempt?: string): Promise<SourceSigninView> {
    const flow = this.flow(id);
    assertName("key", key); // before anything is started for it
    // The note by household.yaml's own rule, before any VM boots: one the config would refuse never gets that far (H1).
    const problem = note?.trim() ? noteProblem(note.trim()) : undefined;
    if (problem) throw new HouseholdError(problem);
    if (flow.mint.kind === "code") {
      if (note !== undefined) throw new HouseholdError(`a ${flow.source.service} sign-in notes its account itself: leave out the note`);
      const { id: signin, url } = await flow.mint.flow.start(key, attempt);
      return { id: signin, key, flow: "code", url };
    }
    return this.startDevice(id, flow.mint.flow, key, note, attempt, flow.reloads === true);
  }

  private async startDevice(source: string, flow: DeviceSignin, key: string, note: string | undefined, attempt?: string, reloads = false): Promise<SourceSigninView> {
    this.sweep();
    if (attempt !== undefined && (this.devices.has(attempt) || this.isRetired(source, key, attempt))) {
      throw new HouseholdError("that sign-in was started or cancelled already: start a new one");
    }
    // One sign-in per key: a new one replaces one starting or waiting (two would write the same store); one being saved
    // can't be replaced, and stays to tell its outcome.
    for (const [id, other] of this.devices) {
      if (other.source !== source || other.key !== key || (other.state.status !== "waiting" && other.state.status !== "starting")) continue;
      if (!this.cancelDevice(id)) throw new HouseholdError(`a sign-in of key '${key}' is being saved right now: wait a moment, then sign in again if you still want to`);
    }
    // Its key's name held across sources while it runs (A9): refused while another source's operation holds it.
    const held = this.deps.fence?.(source, key);
    if (typeof held === "string") throw new HouseholdError(held);
    // Its id first, before anything is awaited: it can be cancelled (and followed) while its VM comes up (M4).
    const id = attempt ?? randomUUID();
    const controller = new AbortController();
    const at = this.now();
    // No phase until one comes (waiting for a place is said only when the start really waits).
    const entry: DeviceEntry = { source, key, state: { status: "starting" }, cancel: () => { controller.abort(); return true; }, startedAt: at, at, ...(held ? { release: held } : {}) };
    this.devices.set(id, entry);
    const phase = (next: SigninPhase) => {
      if (entry.progress?.phase === next) return;
      entry.progress = { phase: next, since: this.now(), startedAt: entry.progress?.startedAt ?? at };
    };
    let login: Awaited<ReturnType<DeviceSignin["start"]>>;
    try {
      login = await flow.start(key, note, { progress: phase, signal: controller.signal });
    } catch (error) {
      if (this.devices.get(id) === entry) this.retire(id, entry);
      throw error instanceof HouseholdError ? error : new HouseholdError(NOT_FINISHED);
    }
    // Cancelled or replaced while it started: a late result never stands for the next attempt.
    if (this.devices.get(id) !== entry || controller.signal.aborted) {
      login.cancel();
      throw new HouseholdError("this sign-in was cancelled or replaced before it started; start again if you still want it");
    }
    entry.state = { status: "waiting" };
    // Its code is out now: never swept as left behind before anyone has had a chance to ask about it (M6).
    entry.at = this.now();
    delete entry.progress;
    entry.cancel = login.cancel;
    login.done.then(
      async () => {
        this.letGo(entry);
        if (!reloads) await this.deps.apply().catch(() => undefined);
        entry.state = { status: "done", key };
        entry.at = this.now();
      },
      (error) => {
        this.letGo(entry);
        // Only Household's own words (a source's fixed ones), never another error's text (a config path, say).
        entry.state = { status: "failed", error: error instanceof HouseholdError ? error.message : NOT_FINISHED };
        entry.at = this.now();
      },
    );
    return { id, key, flow: "device", url: login.url, code: login.code };
  }

  /** Key `key`'s sign-in through source `id`, as far as it has got. */
  state(id: string, key: string): SourceSigninStateView {
    const flow = this.flow(id);
    assertName("key", key);
    if (flow.mint.kind === "code") {
      const progress = flow.mint.flow.progress(key);
      const waiting = flow.mint.flow.waitingFor(key);
      return { flow: "code", id: waiting?.id ?? null, status: progress ? "starting" : waiting ? "waiting" : "none", progress: progress ?? null };
    }
    const found = this.deviceOf(id, key);
    if (!found) return { flow: "device", id: null, status: "none", progress: null };
    const [signin, entry] = found;
    entry.at = this.now();
    return { flow: "device", id: signin, status: entry.state.status, progress: entry.state.status === "starting" && entry.progress ? entry.progress : null, ...(entry.state.status === "failed" ? { error: entry.state.error } : {}) };
  }

  /** A code sign-in's start, as far as it has got (the alias `GET /api/keys/:key/<word>-signin`). */
  codeProgress(id: string, key: string): { progress: SourceSigninStateView["progress"]; waiting: boolean } {
    const flow = this.codeFlow(id);
    assertName("key", key);
    return { progress: flow.progress(key) ?? null, waiting: flow.waitingFor(key) !== undefined };
  }

  /** The person's code for code sign-in `signin` of source `id`; its key is saved. */
  async finish(id: string, signin: string, code: string): Promise<SigninAccount> {
    return this.codeFlow(id).finish(signin, code);
  }

  /** The code for key `key`'s sign-in waiting for one (a CLI's `--code`: it knows the key, not the sign-in). */
  async finishKey(id: string, key: string, code: string): Promise<SigninAccount> {
    const flow = this.codeFlow(id);
    assertName("key", key);
    const waiting = flow.waitingFor(key);
    if (!waiting) throw new HouseholdError(`no sign-in of key '${key}' waits for a code (they last 10 minutes): start one with house key signin ${id} ${key} --link`);
    return flow.finish(waiting.id, code);
  }

  /**
   * Ends key `key`'s sign-in through source `id`: with `signin`, only that one, if it is still the key's (a terminal's
   * Ctrl-C leaves alone a sign-in started elsewhere since); without, whatever is under way, a start still coming up too.
   * `tooLate`: a device sign-in already being saved, which can't be cancelled any more (its outcome still comes). A cancel
   * by an id not seen yet (its POST still on its way) is remembered, so that POST never starts (M5).
   */
  async cancelKey(id: string, key: string, signin?: string): Promise<{ tooLate: boolean }> {
    const flow = this.flow(id);
    assertName("key", key);
    if (flow.mint.kind === "code") {
      if (signin === undefined) {
        // By key: a flow that tells it says too late while its sign-in saves (round 3 #9).
        const own = flow.mint.flow as { cancelKeyFor?: (key: string) => { tooLate: boolean } };
        if (own.cancelKeyFor) return own.cancelKeyFor(key);
        await flow.mint.flow.cancelKey(key);
      }
      // By its id only: that sign-in, waiting or still starting (a client's own id, before its link exists), never another.
      // (One not seen yet is remembered by a flow that takes the caller's ids: its POST never starts.)
      else {
        // A flow that takes the caller's ids: that very attempt of that key only, and too late once it saves (M6).
        const own = flow.mint.flow as { cancelFor?: (key: string, id: string) => { tooLate: boolean } };
        if (own.cancelFor) return own.cancelFor(key, signin);
        if (flow.mint.flow.waitingFor(key)?.id === signin) await flow.mint.flow.cancel(signin);
        // A built-in flow knows no caller's id: before its link, the key's start under way ends, as it always did.
        else if (flow.mint.flow.waitingFor(key) === undefined && flow.mint.flow.progress(key) !== undefined) await flow.mint.flow.cancelKey(key);
      }
      return { tooLate: false };
    }
    if (signin !== undefined && !this.devices.has(signin)) this.remember(id, key, signin, true);
    let tooLate = false;
    for (const [each, entry] of [...this.devices]) {
      if (entry.source !== id || entry.key !== key || (signin !== undefined && each !== signin)) continue;
      if (entry.state.status !== "starting" && entry.state.status !== "waiting") continue;
      if (!this.cancelDevice(each)) tooLate = true;
    }
    return { tooLate };
  }

  /** Ends sign-in `signin` of source `id`, whatever key it is for (the old routes, which know the sign-in only). */
  async cancel(id: string, signin: string): Promise<void> {
    const flow = this.flow(id);
    if (flow.mint.kind === "code") return flow.mint.flow.cancel(signin);
    const entry = this.devices.get(signin);
    if (entry?.source === id && (entry.state.status === "starting" || entry.state.status === "waiting")) this.cancelDevice(signin);
  }

  /** Device sign-in `signin`'s outcome (the old `GET /api/onboarding/<word>/login/:id`). */
  deviceStatus(id: string, signin: string): LoginStatus {
    this.flow(id);
    const entry = this.devices.get(signin);
    if (!entry || entry.source !== id) throw new NotFoundError("no such sign-in (it ended, or Household restarted): start again");
    entry.at = this.now();
    return entry.state;
  }

  stopAll(): void {
    clearInterval(this.sweeper);
    for (const id of [...this.devices.keys()]) this.cancelDevice(id);
  }

  private flow(id: string): SourceFlow {
    const flow = this.flows.get(id);
    if (!flow) {
      const known = [...this.flows.keys()];
      throw new NotFoundError(`no sign-in source '${shownName(id, "source")}' here${known.length ? ` (${known.join(", ")})` : ""}`);
    }
    return flow;
  }

  private codeFlow(id: string): CodeSignin {
    const flow = this.flow(id);
    if (flow.mint.kind !== "code") throw new HouseholdError(`a ${flow.source.service} sign-in takes no code here: it is entered at its link`);
    return flow.mint.flow;
  }

  /** Key `key`'s newest device sign-in through source `id` (one waiting, or the last one's outcome). */
  private deviceOf(id: string, key: string): [string, DeviceEntry] | undefined {
    let newest: [string, DeviceEntry] | undefined;
    for (const pair of this.devices) if (pair[1].source === id && pair[1].key === key && (!newest || pair[1].startedAt >= newest[1].startedAt)) newest = pair;
    return newest;
  }

  /** Ends device sign-in `id` and retires its id; false when it is being saved (too late: it stays, to tell its outcome). */
  private cancelDevice(id: string): boolean {
    const entry = this.devices.get(id);
    if (!entry) return true;
    if ((entry.state.status === "starting" || entry.state.status === "waiting") && !entry.cancel()) return false;
    this.retire(id, entry);
    return true;
  }

  /** A device sign-in's hold on its key's name let go (once). */
  private letGo(entry: DeviceEntry): void {
    const release = entry.release;
    delete entry.release;
    try { release?.(); } catch { /* let go as far as it can be */ }
  }

  /** Sign-in `id` gone from the list, its id never usable again (kept whatever the bounds: it really ran). */
  private retire(id: string, entry: DeviceEntry): void {
    this.letGo(entry);
    this.devices.delete(id);
    this.remember(entry.source, entry.key, id, false);
  }

  /** Whether id `id` of key `key` through source `source` was retired, within RETIRED_KEEP_MS. */
  private isRetired(source: string, key: string, id: string): boolean {
    this.prune();
    return this.retired.get(`${source}/${key}`)?.has(id) ?? false;
  }

  /**
   * Id `id` of key `key` through source `source` retired now. `bounded` (a cancel by an id not seen yet: anyone may send
   * many): refused, nothing forgotten, past RETIRED_PER_KEY of that key or RETIRED_MAX in all; try again once older
   * ones are past their time.
   */
  private remember(source: string, key: string, id: string, bounded: boolean): void {
    this.prune();
    const scope = `${source}/${key}`;
    let ids = this.retired.get(scope);
    if (ids?.has(id)) return;
    if (bounded && ((ids?.size ?? 0) >= RETIRED_PER_KEY || this.retiredCount >= RETIRED_MAX)) {
      throw new HouseholdError(`too many sign-ins of key '${key}' were cancelled just now: try again in a few minutes`);
    }
    if (!ids) this.retired.set(scope, (ids = new Map()));
    ids.set(id, this.now());
    this.retiredCount++;
  }

  /** Forgets the retired ids past RETIRED_KEEP_MS. */
  private prune(): void {
    const old = this.now() - RETIRED_KEEP_MS;
    for (const [scope, ids] of this.retired) {
      for (const [id, at] of ids) {
        if (at >= old) break; // in the order they were retired
        ids.delete(id);
        this.retiredCount--;
      }
      if (!ids.size) this.retired.delete(scope);
    }
  }

  private sweep(): void {
    this.prune();
    const old = this.now() - KEPT_MS;
    // A start still coming up (an image's download) is bounded by its VM, never swept as left behind; one being saved
    // (its cancel refused) stays for its outcome.
    for (const [id, entry] of this.devices) if (entry.at < old && entry.state.status !== "starting") this.cancelDevice(id);
  }
}
