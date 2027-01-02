import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KeyRef, Lease, PluginContext, PluginSigninStore, PluginUtilityVm, SourceOut, SourceRef } from "../../src/plugin-api";
import { CLAUDE_SIGNIN, credentialsFile, EXCHANGE, READ_BACK, RENEW_STATUS, STATUS_MARK, VERIFY, type ClaudeAccount, type ClaudeCredentials } from "../../src/plugins/claude-signin/facts";
import { LEGACY_GRANTS } from "../../src/app/plugins";
import { staticSource, type SigninFacts } from "../../src/core/signin-facts";

/*
 * The Claude sign-in plugin (src/plugins/claude-signin/) as tests drive it without a daemon: a fake clock and timers, a
 * fake sign-in VM that answers Claude Code's commands as the pinned build does (as far as fakes go: an expired access
 * token with a refresh token in reach is refreshed, counted as an exchange) and the verification's profile request,
 * and a store with core's rules in small
 * (one slot, a candidate withholds, promote and reject bound to it, the revision moving on each change). Core's own
 * store is exercised through the daemon (claude-signin-daemon.test.ts) and P6.8a's suites.
 */

/** The shipped facts as Household's registry has them (provider and hosts added there). */
export const FACTS: SigninFacts = LEGACY_GRANTS["claude-signin"]!.signinSource!;
export const ORG = "org-aaaa-1111";
export const MARKER = `${CLAUDE_SIGNIN.marker.prefix}${ORG}`;
const HOUR = 3_600_000;

/** Credentials whose access token is `access` (unique per call), running out at `expiresAt`. */
let seq = 0;
export function credentials(expiresAt: number, extra: Partial<ClaudeCredentials> = {}): ClaudeCredentials {
  const n = ++seq;
  return { accessToken: `sk-ant-oat01-access-${n}-abcdefghijklmnopqrstuvwxyz`, refreshToken: `sk-ant-ort01-refresh-${n}-abcdefghijklmnopqrstuvwxyz`, expiresAt, scopes: ["user:inference", "user:mcp_servers"], ...extra };
}

/** `claude auth status` as Claude Code prints it for a claude.ai login of `account`. */
export const statusJson = (account: Partial<ClaudeAccount> & { orgId: string }) => JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "owner@example.org", orgName: "Example Org", subscriptionType: "max", ...account });

/** The provider's profile answer (`GET /api/oauth/profile`) for a token of organization `orgId`, as the probe's fake has it. */
export const profileJson = (orgId: string) => JSON.stringify({
  account: { uuid: "acct-1111", full_name: "Owner", display_name: "Owner", email: "owner@example.org", has_claude_max: true, has_claude_pro: false },
  organization: { uuid: orgId, name: "Example Org", organization_type: "claude_max", billing_type: "stripe_subscription", rate_limit_tier: "default_claude_max_5x", has_extra_usage_enabled: false },
});

/** What `VERIFY` prints (curl): the body, then its status line (`STATUS_MARK`), as `--write-out` frames it. */
export const curlOutput = (body: string, status = 200) => `${body}\n${STATUS_MARK}${status}\n`;
/** A clean 200 profile of organization `orgId`, as `VERIFY` prints it. */
export const profileAnswer = (orgId: string) => curlOutput(profileJson(orgId));

/** A fake clock and timers bound to it (`advance` runs what comes due, in order). */
export class FakeClock {
  now = Date.parse("2027-01-10T08:00:00Z");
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

/** What the fake VM answers: the login's pane and saved file, the exchange, the statuses; each command recorded. */
export interface VmScript {
  /** Every command run, joined with spaces (stdin beside it), in order, across VMs. */
  ran: { command: string; stdin?: string; lease?: boolean; dispatch?: boolean }[];
  booted: number;
  closed: number;
  /** What the exchange gives (none: it fails); `hold` makes it wait. */
  exchange: () => ClaudeCredentials | undefined;
  hold?: Promise<void>;
  /** Whose the renewal's new tokens are (none: status fails). */
  renewStatus: () => string | undefined;
  /** What a verification's profile request prints (`curlOutput`; none: curl fails), for its stdin (the token's header line). */
  verifyProfile: (stdin?: string) => string | undefined;
  /** Exchanges Claude Code made on its own (an expired access token with a refresh token in reach, as far as fakes go). */
  implicitExchanges: number;
  /** The login: its pane (with the link), what it saves once the code is typed, whose it is. */
  pane: string;
  saved?: ClaudeCredentials;
  loginStatus: () => string | undefined;
  now: () => number;
}

export function vmScript(now: () => number): VmScript {
  return {
    ran: [], booted: 0, closed: 0, implicitExchanges: 0, now,
    exchange: () => credentials(now() + 8 * HOUR, { refreshTokenExpiresAt: now() + 20 * 24 * HOUR }),
    renewStatus: () => statusJson({ orgId: ORG }),
    verifyProfile: () => profileAnswer(ORG),
    pane: "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A\nPaste code here if prompted >",
    loginStatus: () => statusJson({ orgId: ORG }),
  };
}

/** A fake sign-in VM answering Claude Code's commands from `script`. */
export function fakeVm(script: VmScript): PluginUtilityVm {
  script.booted++;
  let renewed: string | undefined;
  let closed = false;
  const same = (command: string[], want: readonly string[]) => command.length === want.length && command.every((part, at) => part === want[at]);
  return {
    exec: async (command, stdin, _timeoutMs, lease, options) => {
      if (closed) return { ok: false, output: "" };
      if (lease && (lease as { ended?: boolean }).ended) return { ok: false, output: "", unrun: true };
      script.ran.push({ command: command.join(" "), ...(stdin === undefined ? {} : { stdin }), ...(lease ? { lease: true } : {}), ...(options?.dispatch ? { dispatch: true } : {}) });
      if (command[0] === "tmux" && command[1] === "capture-pane") return { ok: true, output: script.pane };
      if (command[0] === "tmux" && command[1] === "send-keys") return { ok: true, output: "" };
      if (command[0] === "cat" && command[1] === "/home/agent/.household-signin/.credentials.json") return script.saved ? { ok: true, output: credentialsFile(script.saved) } : { ok: false, output: "" };
      if (command[0] === "env" && command[1] === "CLAUDE_CONFIG_DIR=/home/agent/.household-signin") { const said = script.loginStatus(); return said ? { ok: true, output: said } : { ok: false, output: "" }; }
      if (same(command, EXCHANGE)) {
        if (script.hold) await script.hold;
        const fresh = script.exchange();
        if (!fresh) return { ok: false, output: "" };
        renewed = credentialsFile(fresh);
        return { ok: true, output: "" };
      }
      if (same(command, READ_BACK)) return renewed ? { ok: true, output: renewed } : { ok: false, output: "" };
      if (same(command, RENEW_STATUS)) { const said = script.renewStatus(); return said ? { ok: true, output: said } : { ok: false, output: "" }; }
      if (same(command, VERIFY)) {
        // A refresh token in reach of the VM is one that could be exchanged there.
        if ((stdin ?? "").includes("sk-ant-ort")) script.implicitExchanges++;
        // The provider answers the request's own token only: one header line, nothing else.
        if (!/^Authorization: Bearer sk-ant-oat[\x21-\x7e]+\n$/.test(stdin ?? "")) return { ok: false, output: "" };
        const said = script.verifyProfile(stdin);
        return said ? { ok: true, output: said } : { ok: false, output: "" };
      }
      return { ok: false, output: "" };
    },
    close: async () => { if (!closed) { closed = true; script.closed++; } },
  };
}

/** A sign-in store with core's rules in small, for one key. */
export class FakeStore implements PluginSigninStore {
  readonly key: string;
  readonly account: string;
  rev = 1;
  files: Record<string, string>;
  candidateText?: string;
  verdict = false;
  withheldAs?: "mismatch" | "incomplete" | "diverged";
  life = true;
  holder?: { kind: "exchange" | "verify"; lease: Lease & { ended: boolean } };
  /** Leases refused this many times more (a sign-in's reservation, say). */
  refuseLeases = 0;
  promoted = 0;
  rejected = 0;
  metaWrites: string[] = [];
  private waiters: (() => void)[] = [];

  constructor(key: string, files: Record<string, string>, account = ORG) { this.key = key; this.account = account; this.files = { ...files }; }

  current(): boolean { return this.life; }
  withheld() { return !this.life ? undefined : this.heldBoth ? "diverged" as const : this.heldConflict ? "incomplete" as const : this.verdict ? "foreign" as const : this.candidateText !== undefined ? "pending" as const : this.withheldAs; }
  /** What core answers the next candidate write (round 1): a copy beside it `redundant`, `contested` (its `outside`) or a `conflict`. */
  answer?: "redundant" | "contested" | "conflict";
  /** The live copy a contested candidate waits beside. */
  outside?: string;
  heldBoth = false;
  keptOutside = 0;
  async read(file: string) { if (!this.life) throw new Error("revoked"); const text = this.files[file]; return text === undefined ? undefined : { text, rev: this.rev }; }
  readNow(file: string) { return this.life ? this.files[file] : undefined; }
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
  verifyLease(_label: string) { return this.withheld() === "pending" ? this.take("verify") : undefined; }
  whenFree() { return this.holder ? new Promise<void>((resolve) => this.waiters.push(resolve)) : Promise.resolve(); }
  /** Its run draining (a disable's step 1): a held lease is `closing`. */
  closing = false;
  leaseState(lease: Lease) { return this.life && this.holds(lease) ? (this.closing ? "closing" as const : "live" as const) : "ended" as const; }
  private holds(lease: Lease) { return this.holder?.lease === lease && !(lease as { ended?: boolean }).ended; }
  async writeCandidate(text: string, lease: Lease): Promise<void | "redundant" | "contested" | "conflict"> {
    if (!this.holds(lease)) throw new Error("not its lease");
    const answer = this.answer;
    delete this.answer;
    // The copy saved meanwhile (`outside`, when given) is the file now.
    if (answer === "redundant") { if (this.outside !== undefined) { this.files["credentials.json"] = this.outside; delete this.outside; this.rev++; } return answer; }
    this.candidateText = text; this.rev++;
    if (answer === "conflict") { this.withheldAs = "incomplete"; this.heldConflict = true; }
    if (answer === "contested") { this.outside ??= this.files["credentials.json"]; return answer; }
    return answer;
  }
  /** A conflict's candidate: never pending (withheld for repair). */
  heldConflict = false;
  async promote(d: string, verified: { account: string; outside?: "unverified" }, lease: Lease) {
    if (!this.holds(lease) || this.candidateText === undefined || digest(this.candidateText) !== d || verified.account !== this.account) throw new Error("not promoted");
    if (this.outside !== undefined && verified.outside !== "unverified") throw new Error("contested: not promoted");
    this.files["credentials.json"] = this.candidateText; this.candidateText = undefined; delete this.outside; this.rev++; this.promoted++;
  }
  async keepOutside(d: string, lease: Lease) {
    if (!this.holds(lease) || this.candidateText === undefined || digest(this.candidateText) !== d || this.outside === undefined) throw new Error("not set aside");
    this.files["credentials.json"] = this.outside; this.candidateText = undefined; delete this.outside; this.rev++; this.keptOutside++;
  }
  async choose(): Promise<void> { throw new Error("Claude's contest is decided by its check"); }
  async reserve() { return undefined; }
  async fallBack() { return false; }
  async reserveFailed(): Promise<void> { throw new Error("nothing kept aside"); }
  async holdBoth(d: string, lease: Lease) {
    if (!this.holds(lease) || this.candidateText === undefined || digest(this.candidateText) !== d) throw new Error("not held");
    this.heldBoth = true; this.rev++;
  }
  async reject(d: string, lease: Lease) {
    if (!this.holds(lease) || this.candidateText === undefined || digest(this.candidateText) !== d) throw new Error("not rejected");
    this.verdict = true; this.rev++; this.rejected++;
  }
  async writeMeta(text: string, lease: Lease) { if (!this.holds(lease)) throw new Error("not its lease"); this.files["account.json"] = text; this.metaWrites.push(text); }
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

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
  const ctx = {
    signal: abort.signal,
    log: { info: (text: string) => lines.push(text), warn: (text: string) => lines.push(text), error: (text: string) => lines.push(text), infoAsync: async () => {}, errorAsync: async () => {} },
    // Its sleeps yield to what is under way (microtasks only: never at the mercy of a busy event loop).
    timers: { timeout: clock.timeout, interval: () => () => {}, sleep: async (_ms: number, signal?: AbortSignal) => { if (signal?.aborted) throw new Error("aborted"); for (let i = 0; i < 5; i++) await Promise.resolve(); } },
    agents: { utility: async () => fakeVm(script) },
    signins: { store: (ref: KeyRef) => { const store = stores.get(ref.key); if (!store || !store.life) throw new Error("revoked"); return store; } },
  } as unknown as Pick<PluginContext, "signins" | "agents" | "timers" | "log" | "signal">;
  return { ctx, abort };
}

/** Key `key`'s ref as core hands it (its life opaque). */
export const refOf = (key: string, account = ORG): KeyRef => ({ target: "key", key, account, life: `life-${key}` });

/** A key's files as a sign-in leaves them (credentials and metadata). */
export const pairFiles = (creds: ClaudeCredentials, account: Partial<ClaudeAccount> & { orgId: string } = { orgId: ORG, email: "owner@example.org", orgName: "Example Org" }) => ({
  "credentials.json": credentialsFile(creds),
  "account.json": `${JSON.stringify({ orgId: account.orgId, ...(account.email ? { ownerEmail: account.email } : {}), ...(account.orgName ? { orgName: account.orgName } : {}) }, null, 2)}\n`,
});

/**
 * A key's folder as v0.26 wrote it (`SigninStore.save`): `credentials.json` and `account.json` with the provider's
 * email, org name and plan, and a renewal's `renewedAt`.
 */
export function seedLegacyPair(configDir: string, key: string, creds: ClaudeCredentials, account: ClaudeAccount & { renewedAt?: number } = { orgId: ORG, email: "owner@example.org", orgName: "Example Org", subscriptionType: "max" }): string {
  const folder = join(configDir, CLAUDE_SIGNIN.folder, key);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "credentials.json"), credentialsFile(creds), { mode: 0o600 });
  writeFileSync(join(folder, "account.json"), `${JSON.stringify(account, null, 2)}\n`, { mode: 0o600 });
  return folder;
}

/** The Claude sign-in source's declaration as every consumer reads it (`staticSource` of the shipped facts). */
export const CLAUDE = staticSource(FACTS);
