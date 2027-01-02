import { createHash } from "node:crypto";
import type { KeyRef, Lease, PluginContext, PluginSigninStore, PluginUtilityVm, SourceOut, SourceRef } from "../../src/plugin-api";
import { DONE_MARKER, EXCHANGE, LOGIN_FOLDER, LOGIN_LOG, RENEW_FOLDER, storeOf } from "../../src/plugins/codex-chatgpt/facts";

/*
 * The ChatGPT sign-in plugin (src/plugins/codex-chatgpt/) as tests drive it without a daemon: a fake clock and timers,
 * a fake sign-in VM that answers the renewal's pinned exchange (its driver's word, its completion marker, the store it
 * rewrote) and the device login (its log, the store it saved), and a store with core's rules in small (one slot, a
 * candidate withholds, promote and reject bound to it, the revision moving on each change). Core's own store is
 * exercised through the daemon (codex-chatgpt-daemon.test.ts) and P6.8a's suites.
 */

export const ACCOUNT = "account-1";

/** A fake JWT with `claims` (never a real token). */
export const fakeJwt = (claims: Record<string, unknown>) =>
  `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln`;

let seq = 0;
/** A ChatGPT store as Codex writes it, with fake tokens: its access token expires at `expiresAt` (epoch ms). */
export function storeText({ expiresAt, account = ACCOUNT, refresh, issuedAt, lastRefreshAt, email = "owner@example.invalid", plan = "plus" }: { expiresAt: number; account?: string; refresh?: string; issuedAt?: number; lastRefreshAt?: number; email?: string; plan?: string }): string {
  const auth = { chatgpt_account_id: account, chatgpt_plan_type: plan };
  return `${JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: fakeJwt({ email, "https://api.openai.com/auth": auth }),
      access_token: fakeJwt({ exp: Math.floor(expiresAt / 1000), n: ++seq, ...(issuedAt !== undefined ? { iat: Math.floor(issuedAt / 1000) } : {}), "https://api.openai.com/auth": auth }),
      refresh_token: refresh ?? "refresh-fake-1",
      account_id: account,
    },
    ...(lastRefreshAt !== undefined ? { last_refresh: new Date(lastRefreshAt).toISOString() } : {}),
  }, null, 2)}\n`;
}

/** The access token of store `text`. */
export const accessOf = (text: string): string => storeOf(text)!.accessToken;

/** A fake clock and timers bound to it (`advance` runs what comes due, in order). */
export class FakeClock {
  now = Date.parse("2027-01-10T08:00:00Z");
  /** Whether a plugin's sleep moves this clock by its length (a loop bounded by time, run to its end). */
  sleepsAdvance = false;
  private readonly timers: { at: number; fn: () => void; id: number }[] = [];
  private next = 0;
  timeout = (fn: () => void, ms: number): (() => void) => {
    const timer = { at: this.now + ms, fn, id: ++this.next };
    this.timers.push(timer);
    return () => { const at = this.timers.indexOf(timer); if (at >= 0) this.timers.splice(at, 1); };
  };
  /** Timers waiting now, by when they fire (relative to now). */
  pending(): number[] { return this.timers.map((timer) => timer.at - this.now).sort((a, b) => a - b); }
  async advance(ms: number): Promise<void> {
    const until = this.now + ms;
    for (;;) {
      await settle();
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const due = this.timers[0];
      if (!due || due.at > until) break;
      this.timers.shift();
      this.now = Math.max(this.now, due.at);
      due.fn();
    }
    this.now = until;
    await settle();
  }
}

/** Lets every promise chain under way run (a few turns of the event loop). */
export async function settle(): Promise<void> { for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve)); }

/** What the fake VM answers: the renewal's exchange and the device login; each command recorded. */
export interface VmScript {
  /** Every command run (its first two parts; the driver scripts are long), in order, across VMs. */
  ran: { command: string; stdin?: string; lease?: boolean; dispatch?: boolean }[];
  booted: number;
  closed: number;
  /** What Codex writes from the store it was given (none: it writes nothing, `failed`); `hold` makes the exchange wait. */
  rotate: (input: string) => string | undefined;
  hold?: Promise<void>;
  /** The driver's word (default: done when it rotated, failed otherwise); `noMarker`: none written (a cut). */
  word?: (rotated: boolean) => string;
  noMarker?: boolean;
  /** A boot held until it resolves (a place, the image); `bootFails`: boots refused this many times more. */
  bootHold?: Promise<void>;
  bootFails?: number;
  /** The device login: its log (the prompt), whether it exits 0, what it saved. */
  log: string;
  loginOk: boolean;
  saved?: string;
  /** The login's exit, released by the test (none: at once). */
  loginHold?: Promise<void>;
}

/** What Codex 0.178.0's device sign-in prints (recorded). */
export const PRINTED = "Follow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m\n\n2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m\n   \u001b[94mFRZT-9KQ2M\u001b[0m\n";

export function vmScript(): VmScript {
  return { ran: [], booted: 0, closed: 0, rotate: () => undefined, log: PRINTED, loginOk: true };
}

const same = (command: string[], want: readonly string[]) => command.length === want.length && command.every((part, at) => part === want[at]);

/** A fake sign-in VM answering Codex's commands from `script` (a renewal's driver and read-backs; the device login). */
export function fakeVm(script: VmScript): PluginUtilityVm {
  script.booted++;
  let closed = false;
  const files = new Map<string, string>();
  return {
    exec: async (command, stdin, _timeoutMs, lease, options) => {
      if (closed) return { ok: false, output: "" };
      if (lease && (lease as { ended?: boolean }).ended) throw new Error("that renewal's lease has ended");
      script.ran.push({ command: command.slice(0, 2).join(" "), ...(stdin === undefined ? {} : { stdin }), ...(lease ? { lease: true } : {}), ...(options?.dispatch ? { dispatch: true } : {}) });
      if (same(command, EXCHANGE)) {
        if (!options?.dispatch) return { ok: false, output: "" };
        if (script.hold) await script.hold;
        const rotated = script.rotate(stdin ?? "");
        files.set(`${RENEW_FOLDER}/auth.json`, rotated ?? stdin ?? "");
        const word = script.word?.(rotated !== undefined) ?? (rotated !== undefined ? "done" : "failed");
        if (!script.noMarker) files.set(`${RENEW_FOLDER}/${DONE_MARKER}`, JSON.stringify({ word, changed: rotated !== undefined }));
        return { ok: true, output: `${word}\n` };
      }
      if (command[0] === "cat" && command[1] !== undefined && files.has(command[1])) return { ok: true, output: files.get(command[1])! };
      if (command[0] === "rm") { files.clear(); return { ok: true, output: "" }; }
      if (command[0] === "bun" && command[1] === "-e" && command[2]?.includes("--device-auth")) {
        files.set(LOGIN_LOG, script.log);
        if (script.loginHold) await script.loginHold;
        if (closed) return { ok: false, output: "" };
        if (script.saved !== undefined) files.set(`${LOGIN_FOLDER}/auth.json`, script.saved);
        return { ok: script.loginOk, output: "" };
      }
      return { ok: false, output: "" };
    },
    close: async () => { if (!closed) { closed = true; script.closed++; } },
  };
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** A sign-in store with core's rules in small, for one key (its one file, `auth.json`). */
export class FakeStore implements PluginSigninStore {
  readonly key: string;
  readonly account: string;
  rev = 1;
  text?: string;
  candidateText?: string;
  verdict = false;
  withheldAs?: "mismatch" | "incomplete" | "diverged";
  life = true;
  holder?: { kind: "exchange" | "verify"; lease: Lease & { ended: boolean } };
  /** Leases refused this many times more (a sign-in's reservation, say). */
  refuseLeases = 0;
  promoted = 0;
  rejected = 0;
  private waiters: (() => void)[] = [];

  constructor(key: string, text: string | undefined, account = ACCOUNT) { this.key = key; this.account = account; if (text !== undefined) this.text = text; }

  current(): boolean { return this.life; }
  withheld() { return !this.life ? undefined : this.heldBoth || this.keptState === "failed" ? "diverged" as const : this.verdict ? "foreign" as const : this.candidateText !== undefined ? "pending" as const : this.withheldAs; }
  /** The live copy a contested candidate waits beside (round 1). */
  outside?: string;
  heldBoth = false;
  /** Reads made, and a one-shot stall of the next one (it takes its snapshot first, then waits: a slow read). */
  reads = 0;
  readStall?: Promise<void>;
  /** Candidate writes refused this many times more (the file system's error). */
  failWrites = 0;
  /** Verify leases asked for. */
  verifyAsks = 0;
  async read(file: string) {
    if (!this.life) throw new Error("revoked");
    if (file !== "auth.json") throw new Error("not its file");
    this.reads++;
    const seen = this.text === undefined ? undefined : { text: this.text, rev: this.rev };
    const stall = this.readStall;
    this.readStall = undefined;
    if (stall) await stall;
    return seen;
  }
  readNow(file: string) { return this.life && file === "auth.json" ? this.text : undefined; }
  async candidate() {
    if (!this.life) throw new Error("revoked");
    return this.candidateText === undefined ? undefined : { text: this.candidateText, digest: digest(this.candidateText), ...(this.verdict ? { verdict: "foreign" as const } : {}), ...(this.outside !== undefined ? { outside: this.outside } : {}) };
  }
  private take(kind: "exchange" | "verify"): Lease | undefined {
    if (!this.life || this.holder) return undefined;
    if (this.refuseLeases > 0) { this.refuseLeases--; return undefined; }
    const lease = { ended: false, end: () => { if (lease.ended) return; lease.ended = true; if (this.holder?.lease === lease) this.holder = undefined; for (const wake of this.waiters.splice(0)) wake(); } };
    this.holder = { kind, lease };
    return lease;
  }
  lease(_label: string) { return this.withheld() !== undefined ? undefined : this.take("exchange"); }
  verifyLease(_label: string) { this.verifyAsks++; return this.withheld() === "pending" ? this.take("verify") : undefined; }
  whenFree() { return this.holder ? new Promise<void>((resolve) => this.waiters.push(resolve)) : Promise.resolve(); }
  /** Whether its run is draining (a disable, a stop): a holder's lease is `closing` then, not ended. */
  closing = false;
  leaseState(lease: Lease) { return !this.life || !this.holds(lease) ? "ended" as const : this.closing ? "closing" as const : "live" as const; }
  private holds(lease: Lease) { return this.holder?.lease === lease && !(lease as { ended?: boolean }).ended; }
  /**
   * The store saved from outside while its exchange ran (it becomes the canonical file): core answers `redundant` (a copy
   * of the same sign-in, nothing written) or `contested` (another sign-in: the candidate written beside it), round 1.
   */
  changedUnder?: { text: string; as: "redundant" | "contested" };
  async writeCandidate(text: string, lease: Lease): Promise<void | "redundant" | "contested" | "conflict"> {
    if (!this.holds(lease)) throw new Error("not its lease");
    if (this.failWrites > 0) { this.failWrites--; throw new Error("EIO"); }
    const changed = this.changedUnder;
    if (changed !== undefined) { this.text = changed.text; delete this.changedUnder; this.rev++; }
    if (changed?.as === "redundant") return "redundant";
    this.candidateText = text; this.rev++;
    if (changed?.as === "contested") { this.outside = changed.text; return "contested"; }
  }
  async promote(d: string, verified: { account: string; outside?: "unverified" }, lease: Lease) {
    if (!this.holds(lease) || this.candidateText === undefined || digest(this.candidateText) !== d || verified.account !== this.account) throw new Error("not promoted");
    if (this.outside !== undefined && verified.outside !== "unverified") throw new Error("contested: not promoted");
    this.text = this.candidateText; this.candidateText = undefined; this.rev++; this.promoted++;
    if (this.keptState === "used") { delete this.keptState; delete this.kept; }
  }
  async keepOutside(d: string, lease: Lease) {
    if (!this.holds(lease) || this.candidateText === undefined || digest(this.candidateText) !== d || this.outside === undefined) throw new Error("not set aside");
    this.text = this.outside; this.candidateText = undefined; delete this.outside; this.rev++;
  }
  /** The copy kept aside by a contest decided by issuance (round 1), and its state. */
  kept?: string;
  keptState?: "ready" | "used" | "failed";
  chosen?: "outside" | "candidate";
  async choose(d: string, pick: "outside" | "candidate", lease: Lease) {
    if (!this.holds(lease) || this.candidateText === undefined || digest(this.candidateText) !== d || this.outside === undefined) throw new Error("not decided");
    if (this.keptState === "ready" || this.keptState === "failed") throw new Error("keeps another copy aside");
    if (pick === "candidate") { this.kept = this.outside; this.text = this.candidateText; } else { this.kept = this.candidateText; this.text = this.outside; }
    this.keptState = "ready"; this.chosen = pick; this.candidateText = undefined; delete this.outside; this.rev++;
  }
  async reserve() { return this.keptState; }
  async fallBack(lease: Lease) {
    if (!this.holds(lease) || this.keptState !== "ready" || this.kept === undefined) return false;
    this.text = this.kept; this.keptState = "used"; this.rev++;
    return true;
  }
  async reserveFailed(lease: Lease) {
    if (!this.holds(lease) || this.keptState !== "used") throw new Error("nothing fallen back to");
    this.keptState = "failed"; this.rev++;
  }
  async holdBoth(d: string, lease: Lease) {
    if (!this.holds(lease) || this.candidateText === undefined || digest(this.candidateText) !== d) throw new Error("not held");
    this.heldBoth = true; this.rev++;
  }
  async reject(d: string, lease: Lease) {
    if (!this.holds(lease) || this.candidateText === undefined || digest(this.candidateText) !== d) throw new Error("not rejected");
    this.verdict = true; this.rev++; this.rejected++;
  }
  async writeMeta(): Promise<void> { throw new Error("its metadata is its sign-in's own file"); }
}

/** What a keeper published, withdrew, said ended or renewing, by key. */
export interface OutLog {
  published: { key: string; token: string; rev: unknown; expiresAt?: number }[];
  withdrawn: { key: string; rev: unknown }[];
  ended: string[];
  renewing: string[];
}

/** A generation's out: its handover and reload's end settled by the test (`commit`). */
export function fakeOut(log: OutLog) {
  const committed = Promise.withResolvers<boolean>();
  const reloaded = Promise.withResolvers<boolean>();
  const out: SourceOut = {
    publish: (ref: SourceRef, value: string, expiresAt?: number) => { log.published.push({ key: (ref as KeyRef).key, token: value, rev: (ref as { rev?: unknown }).rev, ...(expiresAt === undefined ? {} : { expiresAt }) }); },
    withdraw: (ref: SourceRef) => { log.withdrawn.push({ key: (ref as KeyRef).key, rev: (ref as { rev?: unknown }).rev }); },
    renewing: (ref: SourceRef, underway?: Promise<void>) => { if (underway) log.renewing.push((ref as KeyRef).key); },
    ended: (ref: SourceRef) => { log.ended.push((ref as KeyRef).key); },
    committed: committed.promise,
    reloaded: reloaded.promise,
  };
  return { out, commit: (ok = true) => { committed.resolve(ok); reloaded.resolve(ok); } };
}

export const outLog = (): OutLog => ({ published: [], withdrawn: [], ended: [], renewing: [] });

/** A plugin context for the keeper or the flow: the fake clock's timers, stores by key, fake VMs from `script`. */
export function fakeContext(clock: FakeClock, stores: Map<string, FakeStore>, script: VmScript, lines: string[] = []) {
  const abort = new AbortController();
  const vms: PluginUtilityVm[] = [];
  const marks: { slot: string; value: string }[] = [];
  const ctx = {
    signal: abort.signal,
    secrets: { mark: (slot: string, value: string) => { marks.push({ slot, value }); }, release: () => {} },
    log: { info: (text: string) => lines.push(text), warn: (text: string) => lines.push(text), error: (text: string) => lines.push(text), infoAsync: async () => {}, errorAsync: async () => {} },
    // Its sleeps yield to what is under way (microtasks only: never at the mercy of a busy event loop).
    timers: { timeout: clock.timeout, interval: () => () => {}, sleep: async (ms: number, signal?: AbortSignal) => { if (signal?.aborted) throw new Error("aborted"); if (clock.sleepsAdvance) clock.now += ms; for (let i = 0; i < 5; i++) await Promise.resolve(); } },
    agents: {
      utility: async (_source: string, _purpose: string, progress?: (phase: string) => void) => {
        progress?.("queued"); progress?.("image"); progress?.("booting");
        if (script.bootHold) await script.bootHold;
        if (script.bootFails) { script.bootFails--; throw new Error("no VM"); }
        const vm = fakeVm(script);
        vms.push(vm);
        return vm;
      },
    },
    signins: { store: (ref: KeyRef) => { const store = stores.get(ref.key); if (!store || !store.life) throw new Error("revoked"); return store; } },
  } as unknown as Pick<PluginContext, "signins" | "agents" | "timers" | "log" | "signal">;
  return { ctx, abort, vms, marks };
}

/** Key `key`'s ref as core hands it (its life opaque). */
export const refOf = (key: string, account = ACCOUNT): KeyRef => ({ target: "key", key, account, life: `life-${key}` });
