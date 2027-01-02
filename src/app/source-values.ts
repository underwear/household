import type { House } from "../core/household";
import { sourceUseOf } from "../core/agent";
import { timerMs } from "../core/clock";
import { HouseholdError } from "../core/errors";
import type { AgentKey } from "../core/keys";
import { sameEndpoint, type Endpoint } from "../core/network-policy";
import type { CredentialSourceContribution, DescribedCredentialSource, KeyRef, PluginState, SourceOut, SourceRef } from "../core/plugin";
import { refKey, sourceMarker, sourceRefOf, sourceValueProblem } from "../core/secret-sources";
import { formatHosts, isSourceManaged, secretHost, type Secret } from "../core/secrets";
import { removeSecret, writeSecrets } from "../infra/secrets";
import type { PlacedPet } from "./agents";
import { isUnfilledSecret, keyOfSecret, keySecret, ownSecret, type PetKeys } from "./gateway";
import { petKeys } from "./keys";

/*
 * The values credential sources keep, as the gateway fills them in (p4-design.md §5.2, p6-design.md §4.3), for both
 * targets: the workspace secrets a plugin's source keeps, and the keys bots run on that name a sign-in (its tokens).
 * - Prepare (each reload): each secret whose value is a source's marker is resolved in its own workspace (the account
 *   must be one the source lists there; its hosts are those the source may fill too, and on its others its placeholder
 *   is refused); each key some bot about to be placed runs on that names a sign-in is resolved by the source its bot's
 *   harness's use names. Each source that is on is told what to keep, with a new generation and that generation's
 *   `out`; a secret's is superseded from the next prepare on, a key's once a later reload commits. The key sources'
 *   first looks are waited for, and one snapshot of the keys' tokens is what readiness and the credentials are made of.
 * - Publications are staged (a secret's, the latest per ref, redacted from then on; a key's, per generation until its
 *   commit); the apply takes the staged value, never the marker. A secret's file is absent until a value comes; a key's
 *   is empty. One between reloads writes its own file at once.
 * - Commit takes what is staged as of the commit (N4), so a value published meanwhile is never overwritten by an older
 *   one; then each `out.committed` of the reload resolves `true` (the first-look rule: a due renewal starts from it).
 * - A source turned off or failed has its values dropped and its files deleted at once (its disable's step 1, N3); from
 *   then on a request carrying such a placeholder is told its source isn't available.
 * Values live in memory and in the gateway's files only: never in a VM, the log, the database or an error.
 */

/** A credential source of an installed plugin, as the frame sees it (`PluginHost.credentialSources`). */
export interface SourceProvider {
  plugin: string;
  pluginLabel: string;
  id: string;
  /** Its own label while its plugin is on (`DescribedCredentialSource.label`), else its plugin's. */
  label: string;
  /** The hosts its manifest names for its values (`provides.credentialSources[].hosts`): `host`, or `host:port` when not 443. */
  hosts: readonly string[];
  /** Its plugin's state (on and working, degraded, failed, off): what the owner is told of its secrets. */
  state?: PluginState;
  /** What its plugin keeps while it is off, in the owner's words ("<keeps> is kept"): its manifest's `data.keeps`. */
  keeps?: string;
  /** What it describes while its plugin is on: its connect flows. */
  described?: DescribedCredentialSource;
  /** On now: its contribution registered, its plugin's run not ended. */
  active: boolean;
  /** Its plugin's activation now, while on. */
  generation?: number;
  contribution?: CredentialSourceContribution;
  /**
   * Settles once its plugin's activation now has finished (everything of it closed, its storage among them): a call of
   * that activation can write nothing after. None: while it is off.
   */
  finished?: Promise<void>;
  /** Runs `fn` (a call into its code) as its plugin's code under its activation, refused once that ends. */
  run<T>(what: string, fn: () => T, ms?: number): T;
}

export interface SourceValuesDeps {
  /** Where the gateway reads its values from (its secrets folder). */
  directory: string;
  /** Every credential source of every installed plugin, live. */
  sources(): readonly SourceProvider[];
  /** Where its lines go (fixed words, never a value); a key's (a token withdrawn, a source that could not be told) at `error`, else `warn`. */
  log: { info(text: string): void; warn(text: string): void; error?(text: string): void };
  /** A value plugin `plugin`'s source published, redacted from then on (until `expiresAt`, or an hour after it is replaced). */
  mark(plugin: string, slot: string, value: string, expiresAt?: number): void;
  /**
   * The binding of a rule for secret `secret` of `house` from account `account` of `provider` (G1 v4.1,
   * `SourceAccounts.binding`): the workspace's revision, the plugin, the account's own revision, the secret. A waiter, a
   * publication, a staged value or a file of another binding is never served for it. Throws when it can't be told. None:
   * one binding for all (tests of other things).
   */
  binding?(provider: Pick<SourceProvider, "plugin" | "id">, house: string, secret: string, account: string): string;
  /**
   * Account `account`'s revision now (`SourceAccounts.identityOf`), compared at `prepare` with the one taken right before
   * the config it places was read: one that moved since (or had none then) is served nothing from that read.
   */
  identity?(provider: Pick<SourceProvider, "plugin" | "id">, house: string, account: string): string | undefined;
  /** Told each value as it comes: the owner's log keeps it out of its lines once it has rotated too. */
  seen?(value: string): void;
  now?(): number;
  /** Its timers (tests: a controlled clock's). */
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
  /** The waits before a gateway file that could not be written is tried again: doubling from `base`, at most `max` (ms). */
  writeRetryMs?: { base: number; max: number };
  /**
   * The sources of keys' values Household runs itself, by id (`SourceUse.source`), in the order they are told: a key
   * whose bot's harness's use names none of them gets no token, its file empty and its hosts closed.
   */
  keySources?: readonly KeySource[];
  /** The key sources of the plugins installed now (`PluginHost.keySources`), after `keySources`: read at each use. */
  pluginKeySources?(): readonly KeySource[];
  /**
   * Told when a key's token in force (what the gateway puts in) goes or comes back, after the publication (the gateway
   * already has it so): by its source's publication, or by a commit whose generation found it otherwise. The daemon's
   * placement follows.
   */
  changed?(key: string, hasToken: boolean): void;
  /**
   * The end of the reload queue's job the calling `prepare` runs in (`QueueJobs`), if it runs in one: its sources' `out`s
   * are told `reloaded` once it has settled after their commit. None: `reloaded` follows `committed`.
   */
  jobEnded?(): Promise<void> | undefined;
  /**
   * The lives of keys whose sign-ins core stores (p68-design.md §3.2, §3.7, A8): such a key's ref carries its life, and
   * a publication of it counts only with the life and revision its value was read under while they are current
   * (`publishable`); a value whose binding stops being current is dropped at once (`rebind`) and never used after.
   * None: no source's keys are bound so.
   */
  keyLives?: {
    stored(source: string): boolean;
    life(source: string, key: string): string | undefined;
    current(source: string, key: string, life: unknown): boolean;
    publishable(source: string, key: string, life: unknown, rev: unknown): boolean;
    /** Whether `value` is one the key's canonical file holds now (m10): a value not read from it is never served. */
    holds?(source: string, key: string, life: unknown, value: string): boolean;
    /** Whether the key's renewed sign-in waits for a check (its life withheld `pending`): what its 503 says (m2). */
    checking?(source: string, key: string): boolean;
  };
}

/**
 * A source of keys' values Household runs itself: the built-in sign-ins (`keeperSource`, app/credential-sources.ts),
 * until they become plugins (P6.8, P6.9). Told what to keep as a plugin's source is (`CredentialSourceContribution.keep`),
 * with what a keeper is started with besides.
 */
export interface KeySource {
  /** Its id (`CredentialSource.id`): what a key's source use names. */
  readonly id: string;
  /**
   * The plugin it is a source of (`PluginHost.keySources`), with its label as the owner sees it; none for the built-in
   * sign-ins. Its run's end (`SourceValues.ended`) reaches its keys: turned off, their tokens go at once; failed, they are
   * held at most `FAILED_SOURCE_HOLD_MS` (p6-design.md §2.10, N3).
   */
  readonly plugin?: { readonly id: string; readonly label: string };
  /**
   * Whether its plugin is failed now (in this run, or at its start before anything was registered): its keys are told
   * it is not working, never that it is off. Absent: never.
   */
  failed?(): boolean;
  /**
   * Whether it is on now; absent: always. While it is off it is told nothing, what it publishes goes nowhere, and its
   * keys are told `source-off` (before a token is used, too).
   */
  active?(): boolean;
  /** Found off at a reload: whatever it runs for its keys ends (its keepers); its next `keep` starts afresh. */
  off?(): void;
  /**
   * What to keep from now on, with a new generation and its `out` (`refs`: every key it keeps; none: nothing). `keys`:
   * the keys the refs name, as household.yaml has them (in the same order); `log`, fixed words only; `mayRenew`, false
   * once Household is stopping. Resolves once its first publications are done.
   */
  keep(generation: number, refs: readonly KeyRef[], out: SourceOut, given: { keys: readonly AgentKey[]; log(text: string): void; mayRenew(): boolean }): void | Promise<void>;
  /** Household stops: whatever it runs ends. */
  stop(): void;
}

/** What the apply takes for a source's secret (`petKeys`): its value staged now (none: no file), and the hosts it may go to. */
export interface SourcedSecrets {
  /** `binding`: what the secret's gateway rules carry (`CredentialRule.binding`), and its outlook is asked with. */
  of(house: string, name: string): { value?: string; hosts: readonly Endpoint[]; binding?: string } | undefined;
}

/** One reload's resolution of the sources' secrets and keys: what its credentials are made with, then committed or dropped. */
export interface SourceStage extends SourcedSecrets {
  /**
   * Settles once every key source's first look is done (at once when the prepare was given no bots): one snapshot of
   * the keys' tokens, by key, what the caller decides readiness by (`readiness`), and what the credentials it publishes
   * for the bots it found ready are made of (`credentials`), so the two never disagree.
   */
  readonly signins: Promise<SigninSnapshot>;
  /**
   * The gateway now has `published` (its rules name the files of the secrets and keys it fills): those files follow
   * what is staged, and the reload's `out`s are told it committed. After `signins` has settled.
   */
  commit(published: PetKeys): void;
  /** The reload failed: its key sources' new generation goes, the one in force stays; its `out`s are told so. */
  cancel(): void;
}

/** The keys' tokens one prepare found (`SourceStage.signins`). */
export interface SigninSnapshot {
  readonly tokens: ReadonlyMap<string, string>;
  /** The gateway's credentials for the bots found ready, from the snapshot (and the secrets' sources' values staged now). */
  credentials(ready: PlacedPet[]): PetKeys;
}

/**
 * How long a failed plugin's key source keeps what it published, at most (p6-design.md §2.10, N3): each token until
 * `min(expiresAt, failure + 8 h)`; one published without `expiresAt` goes at the failure. Within one run only.
 */
export const FAILED_SOURCE_HOLD_MS = 8 * 60 * 60_000;

/** What the log says when key `key`'s token goes: fixed words, never the token. */
export const tokenWithdrawn = (key: string) => `key ${key}: token withdrawn: bots on key ${key} get no answers until it is renewed or signed in again`;
/** What a token's withdrawal says while its sign-in's renewal is under way (m1): its successor comes in a moment, no problem yet. */
export const tokenWithdrawnRenewing = (key: string) => `key ${key}: token withdrawn while its sign-in is renewed; bots on key ${key} wait for the renewed one`;
/** The same, its source's plugin turned off: nothing to renew or sign in again, only the plugin to turn on. */
export const tokenWithdrawnOff = (key: string) => `key ${key}: token withdrawn: its sign-in's plugin is off; bots on key ${key} get no answers until it is on again`;

/**
 * One generation of the keys' tokens (a prepare's): `pending` until its commit, then `live` (the one the gateway's key
 * files follow) until a later commit replaces it; `cancelled` when its reload failed. Only a pending or live
 * generation's publications count.
 */
interface KeyGeneration {
  generation: number;
  state: "pending" | "live" | "replaced" | "cancelled";
  /** The tokens its sources published, by key. */
  tokens: Map<string, string>;
  /** By key, when its token runs out (`SourceOut.publish`'s `expiresAt`), when its source said. */
  until: Map<string, number>;
  /** By key, the timer that withdraws its token once it runs out, while the generation is in force. */
  expiries: Map<string, unknown>;
  /** The keys whose sign-in its sources said ended (`SourceOut.ended`): told so while it is in force. */
  ended: Set<string>;
  /** The keys it keeps, each with its source's id: the files it writes (empty while a key has no token). */
  managed: { key: AgentKey; source: string; account: string }[];
  /** By key, the life and revision a stored source's token was read under (`SourceValuesDeps.keyLives`). */
  bindings: Map<string, { life: unknown; rev: unknown }>;
}

/**
 * A key's renewals under way (each until its promise settles, with the generation that said it) and the requests waiting
 * for one; `publishing` once the last of the generation in force's settled saying its value may still come (P6.8b r4
 * M1): those still waiting keep their own bound for it.
 */
interface KeyRenewal { underway: Map<Promise<unknown>, KeyGeneration>; waiting: Set<() => void>; publishing?: true }

/** A source's secret as one reload resolved it. */
interface Resolved {
  file: string;
  /** `<workspace>/<secret>`, as the log says it. */
  at: string;
  /** Its source's plugin, when it is one installed. */
  plugin?: string;
  label?: string;
  /** Its ref's key, when its source is on and the account is one of the workspace's. */
  key?: string;
  /** The hosts its value goes to: the secret's that its source names too (on its others, its placeholder is refused). */
  hosts: readonly Endpoint[];
  /** Its binding (`SourceValuesDeps.binding`), when its source is on and the account is one of the workspace's. */
  binding?: string;
  /** Its account's scope (`scopeOf`: plugin, source, workspace, account): its epoch's, likewise. */
  scope?: string;
  /** Its source, account, workspace and secret, likewise: its binding as it is now is asked at every request. */
  source?: string;
  account?: string;
  house?: string;
  secret?: string;
}

/** An account's key in a snapshot of every account's revision (`SourceAccounts.identities`). */
export const accountIdentityKey = (provider: Pick<SourceProvider, "plugin" | "id">, house: string, account: string) => `${provider.plugin}\n${provider.id}\n${house}\n${account}`;

/**
 * A value as published: for which binding, and in which epoch of its account's workspace and source (one that ended as
 * an account of it was added or replaced: its earlier values are never served from a file in place of a new one).
 */
interface Staged { value: string; plugin: string; label: string; at: string; timer?: unknown; until?: number; binding?: string; epoch: number }

/** What a request on a secret a source keeps is told once that value has gone, fixed (never the value). */
export const sourceValueWithdrawn = (at: string, label: string) => `secret ${at}: its value from ${label} was withdrawn: requests that carry it are answered without it until a new one comes`;

/** Where an epoch counts: one plugin's source in one workspace. */
const scopeOf = (provider: Pick<SourceProvider, "plugin" | "id">, house: string, account: string) => `${provider.plugin}\n${provider.id}\n${house}\n${account}`;

export class SourceValues {
  /** The latest reload's generation (its prepare): what an older generation's `out` says is ignored from then on. */
  private generation = 0;
  /** The generation the gateway's files follow now (its commit): an older reload's commit changes nothing. */
  private committed = 0;
  /** The latest value per ref (`refKey`). */
  private readonly staged = new Map<string, Staged>();
  /** By ref, the renewal under way (`SourceOut.renewing`), and who waits for it. */
  private readonly renewals = new Map<string, { underway: Promise<unknown>; waiting: Set<() => void> }>();
  /** By gateway file, the secrets the published rules name, as the commit in force resolved them. */
  private live = new Map<string, Resolved>();
  /** Plugins whose sources' values were withdrawn (turned off, failed) since they were last turned on. */
  private readonly withdrawn = new Set<string>();
  /** What the last commit found wrong with the sources' secrets, one line each (`house doctor`). */
  private problems: string[] = [];
  /** By `<plugin>\n<source>\n<workspace>`, how many times an account there was being added or replaced (`changing`). */
  private readonly epochs = new Map<string, number>();
  /** Lines said once (ignored publications, problems): what was said already. */
  private readonly said = new Set<string>();
  private stopped = false;
  /** By generation, how its reload ended for its `out`s (`SourceOut.committed`), until it is told. */
  private readonly outcomes = new Map<number, (committed: boolean) => void>();
  /** The keys' generation the gateway's key files follow (the last commit's), and the one prepared since, until its commit. */
  private keysInForce?: KeyGeneration;
  private keysPending?: KeyGeneration;
  /**
   * By key, the renewals under way (`SourceOut.renewing`, each until its promise settles, with the generation that said
   * it), and the requests waiting for one. A stop waits for them all (`settled`); a request, only for the generation in
   * force's.
   */
  private readonly keyRenewals = new Map<string, KeyRenewal>();
  /** Keys whose token went as their renewal's candidate entered (said at info): an error if the renewal settles without one back. */
  private readonly handoffs = new Set<string>();
  /** By key, what is wrong with its gateway file now (a write that failed, tried again until it can): `warnings`. */
  private readonly keyWriteProblems = new Map<string, string>();
  /** The retry of the key files' write, while one waits, and how many times so far. */
  private keyWriteRetry?: { handle?: unknown; attempt: number };
  /** Who waits for no renewal of any key to be under way (`settled`). */
  private readonly quiet = new Set<() => void>();
  /** Whether a key source may start a renewal (its `mayRenew`): no longer once a stop has begun. */
  private renewalsOpen = true;
  /** By plugin, when it failed in this run (`ended(…, "failed")`): its key sources' tokens are held (N3) until it is on or off. */
  private readonly failedSources = new Map<string, number>();

  constructor(private readonly deps: SourceValuesDeps) {}

  /** Every key source: the built-in sign-ins', then the installed plugins' now (one that can't be read: none of theirs). */
  private keySources(): readonly KeySource[] {
    let plugins: readonly KeySource[] = [];
    try { plugins = this.deps.pluginKeySources?.() ?? []; } catch { plugins = []; }
    return [...(this.deps.keySources ?? []), ...plugins];
  }

  /** When key source `source`'s plugin failed in this run, while its tokens are held (N3); none while it is on, or off. */
  private failedSince(source: KeySource): number | undefined {
    return source.plugin ? this.failedSources.get(source.plugin.id) : undefined;
  }

  /** Whether key source `source` is failed now: holding what it published (N3), or failed with nothing ever held. */
  private failedNow(source: KeySource): boolean {
    if (this.failedSince(source) !== undefined) return true;
    try { return source.failed?.() === true; } catch { return false; }
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** The sources as they are now; none when they can't be read. */
  private providers(): readonly SourceProvider[] {
    try { return this.deps.sources(); } catch { return []; }
  }

  /** Says `line` once (until the memory of lines said is full), at `level`. */
  private once(line: string, level: "info" | "warn" = "warn"): void {
    if (this.said.has(line)) return;
    if (this.said.size >= 1000) this.said.clear();
    this.said.add(line);
    try { this.deps.log[level](line); } catch { /* the log's failure is never a publication's */ }
  }

  /**
   * Resolves every source's secret of `houses`, each in its own workspace, and tells each source that is on what to keep
   * (`keep`, a new generation): those some agent about to be placed holds (`uses`; none given: every one). Given the bots
   * about to be placed (`signins`), the keys they run on that name a sign-in too, each told to its source, whose first
   * look is waited for (`SourceStage.signins`). What this reload's credentials take (`of`), and its commit.
   */
  prepare(houses: readonly Pick<House, "name" | "secrets">[], uses: (house: string, secret: string) => boolean = () => true, identities?: ReadonlyMap<string, string>, signins?: { placed: readonly PlacedPet[]; keys: readonly AgentKey[] }): SourceStage {
    const generation = ++this.generation;
    // A reload prepared before and not committed is replaced: its `out`s are told so, its keys' generation goes.
    for (const [earlier, decide] of [...this.outcomes]) if (earlier < generation) { this.outcomes.delete(earlier); decide(false); }
    if (this.keysPending?.state === "pending") this.keysPending.state = "cancelled";
    this.keysPending = undefined;
    const committed = new Promise<boolean>((decide) => { this.outcomes.set(generation, decide); });
    // Its job over as well (whatever followed the commit in it, placing bots and starting VMs): never before the commit,
    // false whenever `committed` is. A source's renewal that boots a VM waits for this (p6-design.md §4.4, M5).
    const ended = this.deps.jobEnded?.();
    const reloaded = committed.then((handed) => (handed ? (ended ?? Promise.resolve()).then(() => true) : false));
    const providers = this.providers();
    const resolved = new Map<string, Resolved>();
    const problems: string[] = [];
    const refs = new Map<SourceProvider, SourceRef[]>();
    const bindings = new Map<string, string>();
    const accounts = new Map<string, readonly string[] | undefined>();
    const accountsOf = (provider: SourceProvider, house: string): readonly string[] | undefined => {
      const at = `${provider.id}\n${house}`;
      if (!accounts.has(at)) {
        let ids: readonly string[] | undefined;
        try {
          const given: unknown = provider.run("accounts", () => provider.contribution!.accounts(house));
          ids = Array.isArray(given) ? given.flatMap((each: unknown) => (each && typeof each === "object" && typeof (each as { id?: unknown }).id === "string" ? [(each as { id: string }).id] : [])) : [];
        } catch { ids = undefined; }
        accounts.set(at, ids);
      }
      return accounts.get(at);
    };
    for (const house of houses) {
      for (const secret of house.secrets ?? []) {
        if (!isSourceManaged(secret.value)) continue;
        const { entry, handed } = this.resolve(house.name, secret, providers, accountsOf, problems, identities);
        resolved.set(`${house.name}\n${secret.name}`, entry);
        if (handed && uses(house.name, secret.name)) {
          refs.set(handed.provider, [...(refs.get(handed.provider) ?? []), handed.ref]);
          if (handed.binding !== undefined) bindings.set(refKey(handed.provider.id, handed.ref), handed.binding);
        }
      }
    }
    // Every source on is told, with what it keeps now: none listed, none needed.
    for (const provider of providers) {
      if (!this.usable(provider)) continue;
      const handed = refs.get(provider) ?? [];
      const out = this.outFor(provider, generation, handed, bindings, committed, reloaded);
      try {
        const result: unknown = provider.run("keep", () => provider.contribution!.keep(generation, Object.freeze(handed.map((ref) => Object.freeze({ ...ref }))), out));
        if (result && typeof (result as { then?: unknown }).then === "function") (result as Promise<unknown>).then(undefined, () => {});
      } catch {
        this.once(`credential source ${provider.label}: could not be told what to keep; its secrets get no new value until a reload tells it again`);
      }
    }
    const of: SourcedSecrets["of"] = (house, name) => {
      const entry = resolved.get(`${house}\n${name}`);
      if (!entry) return undefined;
      // Only a value published for this very binding is staged into the apply.
      const value = entry.key === undefined ? undefined : this.current(entry)?.value;
      return { ...(value === undefined ? {} : { value }), hosts: entry.hosts, ...(entry.binding === undefined ? {} : { binding: entry.binding }) };
    };
    const keys = signins ? this.prepareKeys(generation, signins.placed, signins.keys, committed, reloaded) : undefined;
    // A token that ran out by the time the first looks are done is none (never what readiness or the apply takes).
    const tokensOf = async (): Promise<ReadonlyMap<string, string>> => (keys ? keys.first.then(() => { this.dropExpired(keys.stage); return new Map(keys.stage.tokens); }) : new Map());
    return {
      of,
      signins: tokensOf().then((tokens) => ({ tokens, credentials: (ready: PlacedPet[]) => petKeys(ready, [...signins?.keys ?? []], tokens, houses, { of }) })),
      commit: (published) => {
        const applied = this.commit(generation, resolved, problems, published);
        // The keys' handover never throws: a file that can't be written is tried again, its generation and keeper in force.
        const kept = keys ? this.commitKeys(keys.stage) : true;
        this.decide(generation, applied && kept);
      },
      cancel: () => {
        if (keys?.stage.state === "pending") keys.stage.state = "cancelled";
        this.decide(generation, false);
      },
    };
  }

  /** Tells generation `generation`'s `out`s how its reload ended (once). */
  private decide(generation: number, committed: boolean): void {
    const decide = this.outcomes.get(generation);
    if (!decide) return;
    this.outcomes.delete(generation);
    decide(committed);
  }

  /**
   * Resolves the keys `placed` bots run on that name a sign-in, each by the source its bot's harness's use names, and
   * tells each key source that is on what to keep (a source with none: none), one after another, waiting for each one's
   * first look (`first`). A key whose source Household has none of gets no token: its file is empty, its hosts closed. A
   * source found off is told nothing, and whatever it ran for its keys ends (`KeySource.off`).
   */
  private prepareKeys(generation: number, placed: readonly PlacedPet[], keys: readonly AgentKey[], committed: Promise<boolean>, reloaded: Promise<boolean>): { stage: KeyGeneration; first: Promise<void> } {
    // Each key a bot runs on that names a sign-in, by the source whose marker it is (the bot's own harness's use).
    const bySource = new Map<string, { key: AgentKey; account: string }[]>();
    for (const key of keys) {
      const pet = placed.find((each) => each.key === key.name && sourceUseOf(each.agent, key.value));
      const use = pet && sourceUseOf(pet.agent, key.value);
      if (!use) continue;
      let account: string | undefined;
      try { account = use.marker.account(key.value); } catch { account = undefined; }
      bySource.set(use.source, [...(bySource.get(use.source) ?? []), { key, account: account ?? "" }]);
    }
    const stage: KeyGeneration = { generation, state: "pending", tokens: new Map(), until: new Map(), expiries: new Map(), ended: new Set(), managed: [...bySource].flatMap(([source, own]) => own.map(({ key, account }) => ({ key, source, account }))), bindings: new Map() };
    this.keysPending = stage;
    const first = (async () => {
      for (const source of this.keySources()) {
        // A failed plugin's source (N3) is told nothing: what it published is carried into this generation, held as it
        // was (a bot edit applying meanwhile never drops it).
        if (this.failedSince(source) !== undefined) { this.carryHeld(source, stage); continue; }
        if (!this.keySourceOn(source)) {
          try { source.off?.(); } catch { /* the others are still told */ }
          continue;
        }
        const own = bySource.get(source.id) ?? [];
        // A stored source's key carries its life (none while it has none: its store opens no handle, nothing is served).
        const lifeOf = (name: string) => (this.storedSource(source.id) ? this.deps.keyLives!.life(source.id, name) : undefined);
        const refs: readonly KeyRef[] = Object.freeze(own.map(({ key, account }) => { const life = lifeOf(key.name); return Object.freeze({ target: "key" as const, key: key.name, account, ...(life === undefined ? {} : { life }) }); }));
        const out = this.keyOut(source, stage, new Set(refs.map((ref) => refKey(source.id, ref))), committed, reloaded);
        try { await source.keep(generation, refs, out, { keys: own.map(({ key }) => key), log: (text) => this.keyLog(text), mayRenew: () => this.renewalsOpen }); }
        catch {
          // Fixed words: what it threw may quote a store. Its keys have no token from this generation (their bots unready).
          this.keyLog(`credential source ${source.id}: could not be told what to keep; its keys get no token until the next reload`);
          for (const { key } of own) { stage.tokens.delete(key.name); stage.until.delete(key.name); }
        }
      }
    })();
    return { stage, first };
  }

  /**
   * A failed source's tokens in force carried into generation `stage` (N3), for each key `stage` still gives it with
   * the same account: each held until its end as clamped at the failure, never one without an end, never one run out.
   */
  private carryHeld(source: KeySource, stage: KeyGeneration): void {
    const before = this.keysInForce;
    if (!before) return;
    for (const { key: { name }, source: id, account } of stage.managed) {
      if (id !== source.id) continue;
      const was = before.managed.find((each) => each.key.name === name);
      if (!was || was.source !== id || was.account !== account) continue;
      const token = this.currentToken(before, name);
      const until = before.until.get(name);
      const binding = before.bindings.get(name);
      if (token !== undefined && until !== undefined) { stage.tokens.set(name, token); stage.until.set(name, until); if (binding) stage.bindings.set(name, binding); }
      else if (before.ended.has(name)) stage.ended.add(name);
    }
  }

  /** Whether key source `source` is on (one whose state can't be read: off). */
  private keySourceOn(source: KeySource): boolean {
    if (!source.active) return true;
    try { return source.active() === true; } catch { return false; }
  }

  /** A key's line (a token withdrawn, a source that could not be told): fixed words, never a token. */
  private keyLog(text: string): void {
    try {
      if (this.deps.log.error) this.deps.log.error(text);
      else this.deps.log.warn(text);
    } catch { /* the log's failure is never a publication's */ }
  }

  /**
   * The `out` of generation `stage` of key source `source`, for the refs it was handed (`handed`, by `refKey`: the key and
   * its account). Its publications count while the generation is pending (its commit takes them) or in force (written at
   * once), and while its source is on; once a later reload has committed, or its own failed, they go nowhere. A renewal
   * under way counts whichever generation says it for the stop (`settled`); a request waits only for the one in force's.
   */
  private keyOut(source: KeySource, stage: KeyGeneration, handed: ReadonlySet<string>, committed: Promise<boolean>, reloaded: Promise<boolean>): SourceOut {
    const ignored = (why: string) => this.once(`credential source ${source.id}: what it gave was ignored: ${why}`);
    const refOf = (raw: unknown): KeyRef | undefined => {
      if (this.stopped) return undefined;
      const ref = sourceRefOf(raw);
      if (!ref || ref.target !== "key" || !handed.has(refKey(source.id, ref))) { ignored("it was not asked to keep a value for that key"); return undefined; }
      return ref;
    };
    /**
     * The generations a publication of `ref` goes into now: this one while it is pending or in force and its source is
     * on. A failed source's (N3: only a renewal finishing under its lease runs then, outside any reload, never told a new
     * `out`) goes into whichever generation counts and gives it that key with that account: this one, and the ones a
     * reload carried its key into since.
     */
    const targets = (ref: KeyRef): KeyGeneration[] => {
      if (this.failedSince(source) === undefined) return this.keySourceOn(source) && (stage.state === "pending" || stage.state === "live") ? [stage] : [];
      // A generation whose reload failed or was replaced before its commit never counted: nothing of its out does now.
      if (stage.state === "cancelled") return [];
      const gives = (of: KeyGeneration | undefined): of is KeyGeneration => of !== undefined && (of.state === "pending" || of.state === "live")
        && of.managed.some((each) => each.source === source.id && each.key.name === ref.key && each.account === ref.account);
      return [...new Set([stage, this.keysInForce, this.keysPending])].filter(gives);
    };
    const stored = this.storedSource(source.id);
    /** A stored source's ref's life and revision as it gave them (never trusted for more than a comparison). */
    const boundOf = (raw: unknown): { life: unknown; rev: unknown } => ({ life: (raw as { life?: unknown } | null)?.life, rev: (raw as { rev?: unknown } | null)?.rev });
    /** Whether what a stored source says of `ref` comes from its life now (a withdrawal of a token read under another binding: ignored). */
    const fromNow = (ref: KeyRef, raw: unknown, binding?: { life: unknown; rev: unknown }): boolean => {
      if (!stored) return true;
      const said = boundOf(raw);
      if (!this.deps.keyLives!.current(source.id, ref.key, said.life)) return false;
      if (!binding) return true;
      const held = [stage, this.keysInForce, this.keysPending].map((each) => each?.bindings.get(ref.key)).find((each) => each !== undefined);
      return this.deps.keyLives!.publishable(source.id, ref.key, said.life, said.rev) || (held !== undefined && held.life === said.life && held.rev === said.rev);
    };
    return Object.freeze({
      publish: (raw: SourceRef, value: string, expiresAt?: number) => {
        const ref = refOf(raw);
        if (ref === undefined) return;
        if (typeof value !== "string" || value.length === 0) { ignored(`a value it gave for key ${ref.key} was refused: it is not text`); return; }
        // A stored source's value counts only as read under its key's current life and revision (A8): a late read across
        // a promotion, a candidate's entry or a reset publishes nothing.
        const bound = boundOf(raw);
        if (stored && !this.deps.keyLives!.publishable(source.id, ref.key, bound.life, bound.rev)) { ignored(`a value it gave for key ${ref.key} was read under an earlier sign-in or revision`); return; }
        if (stored && this.deps.keyLives!.holds && !this.deps.keyLives!.holds(source.id, ref.key, bound.life, value)) { ignored(`a value it gave for key ${ref.key} is not its sign-in's`); return; }
        try { this.deps.seen?.(value); } catch { /* the log's memory: never the publication's failure */ }
        let until = typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : undefined;
        // A failed source's value is held at most FAILED_SOURCE_HOLD_MS from its failure; one with no end is none (N3).
        const failedAt = this.failedSince(source);
        if (failedAt !== undefined) until = until === undefined ? failedAt : Math.min(until, failedAt + FAILED_SOURCE_HOLD_MS);
        for (const into of targets(ref)) {
          if (stored) into.bindings.set(ref.key, bound);
          this.setKeyToken(into, ref.key, until !== undefined && until <= this.now() ? undefined : value, until);
        }
      },
      withdraw: (raw: SourceRef) => {
        const ref = refOf(raw);
        if (ref !== undefined && fromNow(ref, raw, boundOf(raw))) for (const into of targets(ref)) this.setKeyToken(into, ref.key, undefined);
      },
      renewing: (raw: SourceRef, underway: Promise<void | "publishing"> | undefined) => {
        const ref = refOf(raw);
        if (ref !== undefined && fromNow(ref, raw)) this.keyRenewing(stage, ref.key, underway);
      },
      ended: (raw: SourceRef) => {
        const ref = refOf(raw);
        if (ref !== undefined && !fromNow(ref, raw)) return;
        // Said by a generation whose publications count, while it has no token for it: until a renewal starts or a token comes.
        if (ref !== undefined) for (const into of targets(ref)) if (!into.tokens.has(ref.key)) into.ended.add(ref.key);
      },
      committed,
      reloaded,
    });
  }

  /**
   * Key `key`'s token in generation `stage` now (none: withdrawn), until `until` if given. In force, its file is written
   * at once, its expiry watched, and a token it withdraws or brings back said and told; pending, it waits for the commit.
   */
  private setKeyToken(stage: KeyGeneration, key: string, token: string | undefined, until?: number, why: "handoff" | "lost" = "lost"): void {
    const had = stage.tokens.has(key);
    if (token) stage.tokens.set(key, token);
    else { stage.tokens.delete(key); stage.bindings.delete(key); }
    if (token && until !== undefined) stage.until.set(key, until);
    else stage.until.delete(key);
    if (token) stage.ended.delete(key);
    if (stage.state !== "live") return;
    this.watchKeyExpiry(stage, key);
    this.writeKeysSafely(stage);
    if (token) this.settleKey(key);
    // A renewal's candidate entering (`handoff`, said by `rebind`) while that renewal is under way is its own step: said
    // at info, and an error after all if the renewal settles with no token back (`settleHandoff`). Any other withdrawal
    // (an expiry, a loss, a source's own) is an error at once (m1).
    if (had && !token) {
      if (why === "handoff" && stage === this.keysInForce && this.liveRenewals(key) > 0) {
        this.handoffs.add(key);
        try { this.deps.log.info(tokenWithdrawnRenewing(key)); } catch { /* the log's failure is never a publication's */ }
      } else this.keyLog(tokenWithdrawn(key));
    }
    if (token) this.handoffs.delete(key);
    if (had !== !!token) this.deps.changed?.(key, !!token);
  }

  /** A token of `stage` that has run out already goes (pending: nothing to say; it was never written). */
  private dropExpired(stage: KeyGeneration): void {
    for (const [key, until] of [...stage.until]) if (until <= this.now()) { stage.tokens.delete(key); stage.until.delete(key); }
  }

  /** In force, key `key`'s token withdrawn once it runs out (the clock read again when its timer fires). */
  private watchKeyExpiry(stage: KeyGeneration, key: string): void {
    this.clearTimer(stage.expiries.get(key));
    stage.expiries.delete(key);
    const until = stage.until.get(key);
    if (until === undefined || stage.state !== "live" || this.stopped) return;
    stage.expiries.set(key, this.setTimer(() => {
      stage.expiries.delete(key);
      if (stage.state !== "live" || this.stopped || stage.until.get(key) !== until) return;
      if (until > this.now()) { this.watchKeyExpiry(stage, key); return; }
      this.setKeyToken(stage, key, undefined);
    }, timerMs(until - this.now())));
  }

  /** Key `key`'s renewal under way until `underway` settles (none: none is any more), as generation `stage` says it. */
  private keyRenewing(stage: KeyGeneration, key: string, underway: Promise<void | "publishing"> | undefined): void {
    const renewal = this.keyRenewals.get(key) ?? { underway: new Map<Promise<unknown>, KeyGeneration>(), waiting: new Set<() => void>() };
    this.keyRenewals.set(key, renewal);
    if (!underway || typeof (underway as { then?: unknown }).then !== "function") {
      for (const [each, of] of [...renewal.underway]) if (of === stage) renewal.underway.delete(each);
      delete renewal.publishing;
    } else {
      // A renewal lifts an end only where it is said: the generation in force's lifts what requests are told.
      stage.ended.delete(key);
      renewal.underway.set(underway, stage);
      delete renewal.publishing;
      const over = (publishing: boolean) => {
        // The generation it belongs to now: a reload's commit moves a renewal under way into its successor (round 1, M2).
        const of = renewal.underway.get(underway);
        if (!renewal.underway.delete(underway) || this.keyRenewals.get(key) !== renewal) return;
        // Its source stopped waiting for its value while that may still come (P6.8b r4 M1): the requests already waiting
        // keep their own bound for it; none more waits (no renewal under way), and a stop no longer waits for it. One of
        // the generation in force that settles plainly has its outcome: nothing more to wait for (Opus m4).
        if (of?.state === "live") {
          if (publishing) renewal.publishing = true;
          else delete renewal.publishing;
        }
        this.settleKey(key);
        if (!this.keysUnderway()) this.hushed();
      };
      Promise.resolve(underway).then((value) => over(value === "publishing"), () => over(false));
    }
    this.settleKey(key);
    if (!this.keysUnderway()) this.hushed();
  }

  /** The files of generation `stage`'s keys, as its tokens are now: a key with none, an empty file. */
  private writeKeys(stage: KeyGeneration): void {
    writeSecrets(this.deps.directory, Object.fromEntries(stage.managed.map(({ key }) => [keySecret(key.name), stage.tokens.get(key.name) ?? ""])));
  }

  /**
   * The key files of the generation in force, written as its tokens are now; one write that fails is tried again on its
   * own (doubling waits, as a secret's file), said in `warnings` until it succeeds, as what the generation in force has
   * then. Never throws: the gateway's rules are this generation's already, and its keeper the one in force.
   */
  private writeKeysSafely(stage: KeyGeneration): void {
    if (stage.state !== "live") return;
    try {
      this.writeKeys(stage);
      this.keyWriteProblems.clear();
      if (this.keyWriteRetry) this.clearTimer(this.keyWriteRetry.handle);
      this.keyWriteRetry = undefined;
    } catch {
      for (const { key } of stage.managed) this.keyWriteProblems.set(key.name, `key ${key.name}: the gateway's copy of its token could not be written: tried again until it can`);
      for (const line of new Set(this.keyWriteProblems.values())) this.once(line);
      if (this.stopped) return;
      const retry = this.keyWriteRetry ?? { attempt: 0 };
      if (retry.handle !== undefined) return;
      const { base, max } = this.deps.writeRetryMs ?? { base: 1000, max: 60_000 };
      retry.handle = this.setTimer(() => {
        retry.handle = undefined;
        if (this.stopped || !this.keysInForce) return;
        this.writeKeysSafely(this.keysInForce);
      }, Math.min(max, base * 2 ** retry.attempt));
      retry.attempt += 1;
      this.keyWriteRetry = retry;
    }
  }

  /**
   * Generation `stage` of the keys in force: the previous one replaced (its publications go nowhere from now on), its
   * tokens that ran out meanwhile dropped, its files written as its tokens are now (one published while policy was being
   * applied among them; a write that fails tried again), and each key whose token this withdraws or brings back said and
   * told. False when it can't be (its reload failed, or a later one committed already).
   */
  private commitKeys(stage: KeyGeneration): boolean {
    if (stage.state !== "pending") return false;
    const before = this.keysInForce;
    if (before && before.generation > stage.generation) { stage.state = "cancelled"; return false; }
    if (before) {
      before.state = "replaced";
      for (const timer of before.expiries.values()) this.clearTimer(timer);
      before.expiries.clear();
      // A renewal the generation in force had under way goes on into its successor, for the same key of the same source
      // and account (its new token reaches the new keeper through its store): requests on it are still held. Never one
      // of a pending or cancelled generation, never across an account.
      const refOf = (of: KeyGeneration, name: string) => { const entry = of.managed.find((each) => each.key.name === name); return entry && refKey(entry.source, { target: "key", key: name, account: entry.account }); };
      for (const [name, renewal] of this.keyRenewals) {
        const ref = refOf(before, name);
        if (ref === undefined || ref !== refOf(stage, name)) continue;
        for (const [underway, of] of [...renewal.underway]) if (of === before) renewal.underway.set(underway, stage);
      }
    }
    this.keysInForce = stage;
    stage.state = "live";
    if (this.keysPending === stage) this.keysPending = undefined;
    this.dropExpired(stage);
    if (stage.managed.length) this.writeKeysSafely(stage);
    for (const key of stage.until.keys()) this.watchKeyExpiry(stage, key);
    for (const { key: { name } } of stage.managed) {
      const had = before?.tokens.has(name) ?? false;
      if (stage.tokens.has(name)) this.settleKey(name);
      if (had === stage.tokens.has(name)) continue;
      if (!stage.tokens.has(name)) this.keyLog(tokenWithdrawn(name));
      this.deps.changed?.(name, stage.tokens.has(name));
    }
    return true;
  }

  /** The renewals of key `key` the generation in force said are under way. */
  private liveRenewals(key: string): number {
    const renewal = this.keyRenewals.get(key);
    return renewal ? [...renewal.underway.values()].filter((stage) => stage.state === "live").length : 0;
  }

  /**
   * Whoever waits on key `key`'s renewal hears it is over (a token came, or it has its outcome) once the generation in
   * force has none under way, or has the token; its record goes once none of any generation is.
   */
  private settleKey(key: string): void {
    const renewal = this.keyRenewals.get(key);
    if (!renewal) return;
    if ((this.liveRenewals(key) === 0 && !renewal.publishing) || this.keysInForce?.tokens.has(key)) for (const done of [...renewal.waiting]) done();
    // Kept while requests still wait for a value being published (each to its own bound), so a token coming finds them.
    if (renewal.underway.size === 0 && (!renewal.publishing || renewal.waiting.size === 0)) this.keyRenewals.delete(key);
    this.settleHandoff(key);
  }

  /**
   * A candidate's handoff (`setKeyToken`'s `handoff`) once its renewal has settled: the promoted token back, nothing more
   * to say; still none, the withdrawal was a real one after all, said as an error (m1).
   */
  private settleHandoff(key: string): void {
    if (!this.handoffs.has(key)) return;
    if (this.keysInForce?.tokens.has(key)) { this.handoffs.delete(key); return; }
    if (this.liveRenewals(key) > 0) return;
    this.handoffs.delete(key);
    this.keyLog(tokenWithdrawn(key));
  }

  private keysUnderway(): boolean { return [...this.keyRenewals.values()].some((renewal) => renewal.underway.size > 0); }

  /** Whoever waits for no renewal of any key to be under way hears it. */
  private hushed(): void {
    for (const done of [...this.quiet]) done();
    this.quiet.clear();
  }

  /**
   * No key source starts a renewal from now on (its `mayRenew`): a stop closes it first, then waits for the renewals
   * under way (`settled`), so none starts during that wait that nothing would wait for.
   */
  closeRenewals(): void { this.renewalsOpen = false; }

  /**
   * Resolves once no renewal of any key is under way (each one a source said started has its outcome), at once when
   * none is: a stop waits for it, as a renewal's new tokens are the only live ones until they are saved.
   */
  settled(): Promise<void> {
    if (!this.keysUnderway()) return Promise.resolve();
    return new Promise<void>((done) => { this.quiet.add(done); });
  }

  /** Key `key`'s source, when it is a registered one (the generation in force's, else the one being applied's). */
  private keySourceOf(key: string): KeySource | undefined {
    const id = this.managedSourceOf(key);
    return id === undefined ? undefined : this.keySources().find((each) => each.id === id);
  }

  /** The source id key `key`'s managed entry names (its harness's use of its marker), whatever source is registered now. */
  private managedSourceOf(key: string): string | undefined {
    return (this.keysInForce?.managed ?? this.keysPending?.managed)?.find((each) => each.key.name === key)?.source;
  }

  /**
   * Whether sign-in `key`, with no token now, gets one again (`TokenOutlook`): `source-off` while its source is off
   * (asked before a token is used too, and again after a hold); `source-failed` (with its plugin's label) while its
   * plugin has failed in this run and it has no token held nor a renewal finishing; `ended` once the generation in force's source said so
   * (until a renewal starts or a token comes); else, while that generation's renewal is under way, what settles once it
   * has its outcome (or the key a token), or once `signal` aborts (the caller's bound): then it waits no more.
   */
  private keyOutlook(key: string, signal?: AbortSignal, value?: string, intended?: string): { ended: true | "source-off" | "source-failed"; label?: string } | { moved: true } | { renewal?: Promise<void>; none?: true; life?: string; checking?: true } {
    const source = this.keySourceOf(key);
    const id = this.managedSourceOf(key);
    // A stored source's key (its sign-ins core stores): the request is bound to the life it was first vetted under
    // (`life`, "" while the key has none); asked again with that binding (after a hold, right before it goes), a life
    // changed meanwhile (signed in again, removed and added) is `moved`: 503, tried again, never the successor's token.
    // Bound by the managed entry's source id, registered now or not (GPT M6).
    const stored = id !== undefined && this.storedSource(id);
    const life = stored ? this.liveLife(id, key) : undefined;
    if (intended !== undefined && life !== undefined && intended !== life) return { moved: true };
    const bound = life === undefined ? {} : { life };
    // A stored source with no source registered for it (its plugin missing, or replaced by a local copy that gets none):
    // unavailable, refused at once in the off words (§2.1's static unavailable entry), never "being renewed".
    if (stored && !source) return { ended: "source-off" };
    // A failed plugin's source (N3) is neither on nor off: what it holds is used until its hold ends, then refused.
    const failed = source && this.failedNow(source) ? source : undefined;
    if (source && !failed && !this.keySourceOn(source)) return { ended: "source-off", ...(source.plugin ? { label: source.plugin.label } : {}) };
    // The keys' generations decide, never a file alone: what the gateway found in it (`value`) is used only while it is
    // a current token of the generation in force, or of the one its reload is applying now (the snapshot its apply wrote).
    if (value !== undefined && (value === this.currentToken(this.keysInForce, key) || value === this.currentToken(this.keysPending, key))) return bound;
    // Anything else on disk (a token run out or withdrawn that a write could not correct): not used, as if none. A
    // renewed sign-in waiting for its check says so (m2).
    let checking = false;
    try { checking = stored && this.deps.keyLives!.checking?.(id, key) === true; } catch { checking = false; }
    const waits = checking ? { ...bound, checking: true as const } : bound;
    const none = value === undefined ? waits : { none: true as const, ...waits };
    const renewal = this.keyRenewals.get(key);
    const ended = this.keysInForce?.ended.has(key) === true && this.currentToken(this.keysInForce, key) === undefined;
    // A failed source's key with no token held any more, and no renewal finishing under its lease: refused in its own words.
    const held = this.currentToken(this.keysInForce, key) !== undefined || this.currentToken(this.keysPending, key) !== undefined;
    if (!renewal || this.liveRenewals(key) === 0) return failed && !held ? { ended: "source-failed", ...(failed.plugin ? { label: failed.plugin.label } : {}) } : ended ? { ended: true } : none;
    if (signal?.aborted) return none;
    return {
      ...none,
      renewal: new Promise<void>((done) => {
        const finish = () => {
          renewal.waiting.delete(finish);
          signal?.removeEventListener("abort", finish);
          // The last request waiting for a value being published gone: its record with it (none under way any more).
          if (renewal.waiting.size === 0 && renewal.underway.size === 0 && this.keyRenewals.get(key) === renewal) this.keyRenewals.delete(key);
          done();
        };
        renewal.waiting.add(finish);
        signal?.addEventListener("abort", finish, { once: true });
      }),
    };
  }

  /** Stored source `source`'s key `key`'s life now ("" while it has none, or it is revoked): what a request is bound to. */
  private liveLife(source: string, key: string): string {
    try { return this.deps.keyLives!.life(source, key) ?? ""; } catch { return ""; }
  }

  /** Key `key`'s token in `stage` now, unless it has run out (or `stage` is no generation whose tokens count). */
  private currentToken(stage: KeyGeneration | undefined, key: string): string | undefined {
    if (!stage || (stage.state !== "live" && stage.state !== "pending")) return undefined;
    const token = stage.tokens.get(key);
    const until = stage.until.get(key);
    if (token === undefined || (until !== undefined && until <= this.now())) return undefined;
    // A stored source's token only while the life and revision it was read under are current (checked at each request).
    const entry = stage.managed.find((each) => each.key.name === key);
    if (entry && this.storedSource(entry.source)) {
      const binding = stage.bindings.get(key);
      if (!binding || !this.deps.keyLives!.publishable(entry.source, key, binding.life, binding.rev)) return undefined;
    }
    return token;
  }

  /**
   * The key files a publication is about to write, checked now (M5): a key's value that is no current token of the
   * generation in force or of the one being applied (its life revoked, its revision moved, run out) is written empty.
   */
  revalidate(secrets: Readonly<Record<string, string>>): Record<string, string> {
    const out: Record<string, string> = { ...secrets };
    for (const [file, value] of Object.entries(secrets)) {
      const key = keyOfSecret(file);
      if (key === undefined || value === "") continue;
      // Only a sign-in's key in the publication being written (the generation being applied, else the one in force): a
      // literal key that took the name is the owner's, written as it is (round 3 #8), whatever an older generation kept.
      const incoming = this.keysPending ?? this.keysInForce;
      if (!incoming?.managed.some((each) => each.key.name === key)) continue;
      if (value !== this.currentToken(incoming, key)) out[file] = "";
    }
    return out;
  }

  /** Whether source `id`'s keys are bound to lives (their sign-ins core stores). */
  private storedSource(id: string): boolean {
    try { return this.deps.keyLives?.stored(id) === true; } catch { return false; }
  }

  /**
   * Key `key` of stored source `source`: its life or revision moved (a candidate's entry, a promotion, an add's install,
   * a suspension, a revocation). A token no longer bound to what is current goes at once from every generation that
   * counts, and the gateway's copy with it (its file emptied in the same step).
   */
  rebind(source: string, key: string): void {
    if (!this.storedSource(source)) return;
    for (const stage of [this.keysInForce, this.keysPending]) {
      if (!stage || !stage.tokens.has(key)) continue;
      const entry = stage.managed.find((each) => each.key.name === key);
      if (!entry || entry.source !== source) continue;
      const binding = stage.bindings.get(key);
      if (binding && this.deps.keyLives!.publishable(source, key, binding.life, binding.rev)) continue;
      // Its renewal's candidate entering (the life withheld for its check) is a handoff; anything else, a real withdrawal.
      let handoff = false;
      try { handoff = this.deps.keyLives!.checking?.(source, key) === true; } catch { handoff = false; }
      this.setKeyToken(stage, key, undefined, undefined, handoff ? "handoff" : "lost");
    }
  }

  /**
   * Whether sign-in source `id` is off now (its plugin turned off, or a stored source with none registered), as the
   * gateway refuses its keys' requests (`source-off`): with its plugin when known. A failed one is not off (N3). Asked
   * by the source's id (what a bot's source use names), never through a generation's keys, so every reader of one
   * moment agrees whichever generation holds the key (p6-design.md §4.9).
   */
  sourceOff(id: string): { plugin?: { id: string; label: string } } | undefined {
    const source = this.keySources().find((each) => each.id === id);
    if (!source) return this.storedSource(id) ? {} : undefined;
    if (this.failedNow(source) || this.keySourceOn(source)) return undefined;
    return source.plugin ? { plugin: { id: source.plugin.id, label: source.plugin.label } } : {};
  }

  /** Whether sign-in `key`'s source said it has ended (until a renewal starts or a token comes): what status says of it. */
  hasEnded(key: string): boolean { return this.keysInForce?.ended.has(key) ?? false; }

  /** Whether sign-in `key` has a token in force now, as the gateway puts it in. */
  hasToken(key: string): boolean { return this.keysInForce?.tokens.has(key) ?? false; }

  /** The sign-ins' tokens in force, as the gateway puts them in: what a log must never quote. */
  tokens(): string[] { return [...this.keysInForce?.tokens.values() ?? []]; }

  /** A source that may be told what to keep: on, and not withdrawn. */
  private usable(provider: SourceProvider): boolean {
    return provider.active && provider.contribution !== undefined && !this.withdrawn.has(provider.plugin);
  }

  /** One source's secret of workspace `house`, resolved there; what is wrong with it said in `problems`. */
  private resolve(house: string, secret: Pick<Secret, "name" | "value" | "hosts">, providers: readonly SourceProvider[], accountsOf: (provider: SourceProvider, house: string) => readonly string[] | undefined, problems: string[], identities?: ReadonlyMap<string, string>): { entry: Resolved; handed?: { provider: SourceProvider; ref: SourceRef; binding?: string } } {
    const at = `${house}/${secret.name}`;
    const base = { file: ownSecret(house, secret.name), at, hosts: [] as Endpoint[] };
    // Refused everywhere the secret goes: its placeholder is never sent on unfilled.
    const refused = (why: string, provider?: SourceProvider) => {
      problems.push(`secret ${at}: ${why}: requests that carry it are refused`);
      return { entry: { ...base, hosts: secret.hosts, ...(provider ? { plugin: provider.plugin, label: provider.label } : {}) } };
    };
    const marker = sourceMarker(secret.value);
    if (!marker) return refused("its value names a credential source in a form Household can't read (household-source:<source>:<account>)");
    const provider = providers.find((each) => each.id === marker.source);
    if (!provider) return refused(`it comes from credential source ${marker.source}, which no plugin installed provides`);
    if (!this.usable(provider)) return refused(`it comes from plugin ${provider.pluginLabel}, which is not on`, provider);
    const ids = accountsOf(provider, house);
    if (ids === undefined) return refused(`plugin ${provider.pluginLabel} could not list its accounts`, provider);
    // An account of another workspace's (or none): never served here, whatever the source would give.
    if (!ids.includes(marker.account)) return refused(`it names an account of ${provider.label} that is not this workspace's`, provider);
    const declared = provider.hosts.flatMap((text) => { const host = secretHost(text); return "problem" in host ? [] : [host]; });
    const hosts = secret.hosts.filter((host) => declared.some((each) => sameEndpoint(each, host)));
    const outside = secret.hosts.filter((host) => !hosts.includes(host));
    if (outside.length) problems.push(`secret ${at}: ${provider.label} gives values only for ${formatHosts(declared).join(", ")}: it is not filled in on ${formatHosts(outside).join(", ")}`);
    let binding: string | undefined;
    // Its account unsettled, or the records unreadable: refused in those very words.
    try { binding = this.deps.binding?.(provider, house, secret.name, marker.account); } catch (error) { return refused(error instanceof HouseholdError ? error.message : "Household's records of its source's accounts can't be read now", provider); }
    // The config placed was read before its account moved (removed and added again, settled since, or none then): its
    // marker was never confirmed for the account there now. Withheld until a read after that change confirms it (every
    // settlement asks one).
    if (identities && this.deps.identity) {
      const then = identities.get(accountIdentityKey(provider, house, marker.account));
      if (then === undefined || then !== this.deps.identity(provider, house, marker.account)) return refused(`account ${marker.account} of ${provider.label} changed since household.yaml was read: it gets nothing until Household reads it again`, provider);
    }
    const ref: SourceRef = { target: "secret", house, secret: secret.name, account: marker.account };
    return { entry: { ...base, plugin: provider.plugin, label: provider.label, key: refKey(provider.id, ref), hosts, ...(binding === undefined ? {} : { binding }), scope: scopeOf(provider, house, marker.account), source: provider.id, account: marker.account, house, secret: secret.name }, handed: { provider, ref, ...(binding === undefined ? {} : { binding }) } };
  }

  /** The `out` of generation `generation` of `provider`, for the refs it was handed. */
  private outFor(provider: SourceProvider, generation: number, handed: readonly SourceRef[], bindings: ReadonlyMap<string, string>, committed: Promise<boolean>, reloaded: Promise<boolean>): SourceOut {
    const keys = new Set(handed.map((ref) => refKey(provider.id, ref)));
    const born = provider.generation;
    const ignored = (why: string) => this.once(`credential source ${provider.label}: what it gave was ignored: ${why}`);
    const check = (raw: unknown): { key: string; at: string; house: string; account: string } | undefined => {
      if (this.stopped) return undefined;
      // Superseded as soon as a later reload has asked again (its prepare), committed or not (§5.2).
      if (generation < this.generation) { ignored("a later reload asked it again"); return undefined; }
      const now = this.providers().find((each) => each.id === provider.id && each.plugin === provider.plugin);
      if (!now?.active || now.generation !== born || this.withdrawn.has(provider.plugin)) { ignored("its run is over"); return undefined; }
      const ref = sourceRefOf(raw);
      const key = ref?.target === "secret" ? refKey(provider.id, ref) : undefined;
      if (ref?.target !== "secret" || !key || !keys.has(key)) { ignored("it was not asked to keep a value for that secret"); return undefined; }
      return { key, at: `${ref.house}/${ref.secret}`, house: ref.house, account: ref.account };
    };
    return Object.freeze({
      publish: (raw: SourceRef, value: string, expiresAt?: number) => {
        const found = check(raw);
        if (!found) return;
        const problem = sourceValueProblem(value);
        if (problem) { ignored(`a value it gave for secret ${found.at} was refused: ${problem}`); return; }
        const until = typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : undefined;
        if (until !== undefined && until <= this.now()) { ignored(`a value it gave for secret ${found.at} had expired already`); return; }
        try { this.deps.mark(provider.plugin, `source/${provider.id}/${found.at}`, value, until); } catch { /* a mark never fails */ }
        try { this.deps.seen?.(value); } catch { /* the log's memory: never the publication's failure */ }
        // For the binding it was handed under, in its account's epoch now.
        const binding = bindings.get(found.key);
        this.stage(found.key, { value, plugin: provider.plugin, label: provider.label, at: found.at, ...(binding === undefined ? {} : { binding }), epoch: this.epochs.get(scopeOf(provider, found.house, found.account)) ?? 0 }, until);
      },
      withdraw: (raw: SourceRef) => {
        const found = check(raw);
        if (found) this.drop(found.key, sourceValueWithdrawn);
      },
      renewing: (raw: SourceRef, underway: Promise<void | "publishing"> | undefined) => {
        const found = check(raw);
        if (!found) return;
        if (!underway || typeof (underway as { then?: unknown }).then !== "function") { this.settle(found.key, true); return; }
        const renewal = this.renewals.get(found.key) ?? { underway, waiting: new Set<() => void>() };
        renewal.underway = underway;
        this.renewals.set(found.key, renewal);
        const over = () => { if (this.renewals.get(found.key)?.underway === underway) this.settle(found.key, true); };
        Promise.resolve(underway).then(over, over);
      },
      // A secret's source has no sign-in to end: what it would say is a withdrawal's, which it says as one.
      ended: (raw: SourceRef) => {
        if (check(raw)) ignored("a secret's value is withdrawn (withdraw), never ended");
      },
      committed,
      reloaded,
    });
  }

  private setTimer(fn: () => void, ms: number): unknown {
    if (this.deps.timers) return this.deps.timers.set(fn, ms);
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  }

  private clearTimer(handle: unknown): void {
    if (handle === undefined) return;
    if (this.deps.timers) this.deps.timers.clear(handle);
    else clearTimeout(handle as ReturnType<typeof setTimeout>);
  }

  /**
   * `entry`'s expiry (`until`, absolute) watched: when its timer fires and it is still `key`'s value, the clock is read
   * again, and it is dropped only once `until` has passed; else watched again for what is left (a timer waits at most
   * about 24.8 days: a value published for longer stays in use until its own expiry).
   */
  private watchExpiry(key: string, entry: Staged, until: number): void {
    entry.timer = this.setTimer(() => {
      if (this.staged.get(key) !== entry || this.stopped) return;
      if (until > this.now()) { this.watchExpiry(key, entry, until); return; }
      this.drop(key, (at, label) => `secret ${at}: its value from ${label} expired: requests that carry it are answered without it until a new one comes`);
    }, timerMs(until - this.now()));
  }

  /** `staged` as ref `key`'s value now, until `until` if given; its file written at once where the rules in force name it. */
  private stage(key: string, staged: Staged, until?: number): void {
    const before = this.staged.get(key);
    this.clearTimer(before?.timer);
    const entry: Staged = { ...staged, ...(until === undefined ? {} : { until }) };
    if (until !== undefined) this.watchExpiry(key, entry, until);
    this.staged.set(key, entry);
    this.settle(key, false);
    this.write(key);
  }

  /** Ref `key`'s value gone: its file deleted at once, said (`words`) when it had one. */
  private drop(key: string, words?: (at: string, label: string) => string): void {
    const staged = this.staged.get(key);
    this.clearTimer(staged?.timer);
    this.staged.delete(key);
    this.write(key);
    if (staged && words) { try { this.deps.log.warn(words(staged.at, staged.label)); } catch { /* never the withdrawal's failure */ } }
  }

  /** The files of ref `key` the rules in force name, as what is staged for it now: its value, or no file. */
  private write(key: string): void {
    for (const entry of this.live.values()) if (entry.key === key) this.follow(entry);
  }

  /**
   * One file as what is staged for its secret now (never the marker): written, or deleted. What is staged and what is on
   * disk are apart: a write (or deletion) that fails is tried again on its own, with doubling waits, as what is staged for
   * the file's live entry then; said (`warnings`) until it succeeds; let go once the file is no longer live.
   */
  private follow(entry: Resolved): void {
    const staged = entry.key !== undefined && entry.plugin !== undefined && !this.withdrawn.has(entry.plugin) ? this.current(entry) : undefined;
    const value = staged?.value;
    const until = staged?.until;
    try {
      if (value === undefined) removeSecret(this.deps.directory, entry.file);
      else writeSecrets(this.deps.directory, { [entry.file]: value });
      // What reached disk, and until when: the gateway reads the file only while it is the staged value or a value of
      // its own that has not expired (`outlook`).
      if (value === undefined) this.onDisk.delete(entry.file);
      else this.onDisk.set(entry.file, { value, ...(until === undefined ? {} : { until }), ...(staged?.binding === undefined ? {} : { binding: staged.binding }), epoch: staged!.epoch });
      this.written(entry.file);
    } catch {
      const line = `secret ${entry.at}: the gateway's copy of its value could not be ${value === undefined ? "removed" : "written"}: tried again until it can`;
      this.writeProblems.set(entry.file, line);
      this.once(line);
      this.retryWrite(entry.file);
    }
  }

  /** By gateway file, the value its last successful write put there, when that value runs out, and its binding and epoch. */
  private readonly onDisk = new Map<string, { value: string; until?: number; binding?: string; epoch: number }>();
  /** By gateway file, its write tried again later (a timer while one waits), and how many times so far. */
  private readonly writeRetries = new Map<string, { handle?: unknown; attempt: number }>();
  /** By gateway file, what is wrong with it on disk now (`warnings`). */
  private readonly writeProblems = new Map<string, string>();

  /** `file` is as it should be on disk: no retry of it waits, nothing is said of it. */
  private written(file: string): void {
    const retry = this.writeRetries.get(file);
    if (retry) this.clearTimer(retry.handle);
    this.writeRetries.delete(file);
    this.writeProblems.delete(file);
  }

  private retryWrite(file: string): void {
    if (this.stopped) return;
    const retry = this.writeRetries.get(file) ?? { attempt: 0 };
    if (retry.handle !== undefined) return;
    const { base, max } = this.deps.writeRetryMs ?? { base: 1000, max: 60_000 };
    retry.handle = this.setTimer(() => {
      retry.handle = undefined;
      const entry = this.live.get(file);
      // No longer live (its secret gone, its rule replaced): nothing of it to write.
      if (!entry || this.stopped) { this.written(file); return; }
      this.follow(entry);
    }, Math.min(max, base * 2 ** retry.attempt));
    retry.attempt += 1;
    this.writeRetries.set(file, retry);
  }

  /** Whoever waits on ref `key`'s renewal hears it is over; `forget`: none is under way any more. */
  private settle(key: string, forget: boolean): void {
    const renewal = this.renewals.get(key);
    if (!renewal) return;
    for (const done of [...renewal.waiting]) done();
    if (forget) this.renewals.delete(key);
  }

  private commit(generation: number, resolved: ReadonlyMap<string, Resolved>, problems: readonly string[], published: PetKeys): boolean {
    // A later reload's commit is in force already: this one's resolution is not what the gateway follows.
    if (generation < this.committed) return false;
    this.committed = generation;
    const named = new Set(published.pets.flatMap((pet) => pet.credentials.filter((rule) => rule.managed && rule.match !== undefined).map((rule) => rule.secret)));
    this.live = new Map([...resolved.values()].filter((entry) => named.has(entry.file)).map((entry) => [entry.file, entry]));
    // A file no longer live: no record of what it held (m5: no copy of a token kept for a file that is gone), and no retry
    // of its write waits (the apply's prune has it).
    for (const file of [...this.onDisk.keys()]) if (!this.live.has(file)) this.onDisk.delete(file);
    for (const file of [...this.writeRetries.keys(), ...this.writeProblems.keys()]) if (!this.live.has(file)) this.written(file);
    // A ref no secret names now (gone, its account changed) keeps no value.
    const kept = new Set([...resolved.values()].flatMap((entry) => (entry.key === undefined ? [] : [entry.key])));
    for (const key of [...this.staged.keys()]) if (!kept.has(key)) this.drop(key);
    for (const key of [...this.renewals.keys()]) if (!kept.has(key)) this.settle(key, true);
    // Each file as what is staged as of now (N4): a value published since the credentials were made is the one written.
    for (const entry of this.live.values()) this.follow(entry);
    this.problems = [...problems];
    for (const line of problems) this.once(line);
    return true;
  }

  /** What is staged for `entry` now, when it is of `entry`'s binding (none: nothing for it yet). */
  private current(entry: Resolved): Staged | undefined {
    const staged = entry.key === undefined ? undefined : this.staged.get(entry.key);
    return staged && staged.binding === entry.binding ? staged : undefined;
  }

  /**
   * A change of account `account` of plugin `plugin`'s source `source` in `house` settled (its narrowing, its removal): a
   * new epoch for it alone, so a file of an earlier value is never served in place of a newer one whose write failed; a
   * sibling's change never touches it.
   */
  changing(plugin: string, source: string, house: string, account: string): void {
    const scope = scopeOf({ plugin, id: source }, house, account);
    this.epochs.set(scope, (this.epochs.get(scope) ?? 0) + 1);
  }

  /** Plugin `plugin`'s sources are on (registered): what they publish from now on counts again. */
  register(plugin: string): void {
    this.withdrawn.delete(plugin);
    this.failedSources.delete(plugin);
  }

  /**
   * Plugin `plugin`'s run ends (turned off, failed, Household stopping), at once (its disable's step 1): its sources'
   * values are dropped and their files deleted, and a request carrying such a placeholder is told its source isn't
   * available, until it is on again.
   */
  ended(plugin: string, how: "off" | "failed" | "stop"): void {
    this.withdrawn.add(plugin);
    let had = false;
    for (const [key, staged] of [...this.staged]) {
      if (staged.plugin !== plugin) continue;
      had = true;
      this.drop(key);
    }
    for (const entry of this.live.values()) {
      if (entry.plugin !== plugin) continue;
      if (entry.key !== undefined) this.settle(entry.key, true);
      this.follow(entry);
    }
    if (had && how !== "stop") {
      const label = this.providers().find((each) => each.plugin === plugin)?.pluginLabel ?? plugin;
      try { this.deps.log.warn(`plugin ${label}: ${how === "off" ? "turned off" : "not working"}: the values of its credential sources were withdrawn, and requests that carry their secrets are refused`); } catch { /* never the protocol's failure */ }
    }
    this.keysEnded(plugin, how);
  }

  /**
   * Plugin `plugin`'s key sources, as its run ends (p6-design.md §2.10, §4.7, N3). Turned off (a failed one too): their
   * keys' tokens are withdrawn at once and their files emptied, and requests are told the source is off. Failed: each
   * token is held until `min(its end, now + FAILED_SOURCE_HOLD_MS)`, one with no end withdrawn now; requests use what
   * is held, then are told the plugin is not working. Household stopping: nothing changes. Within one run only.
   */
  private keysEnded(plugin: string, how: "off" | "failed" | "stop"): void {
    const own = this.keySources().filter((each) => each.plugin?.id === plugin);
    if (how !== "failed") this.failedSources.delete(plugin);
    if (!own.length || how === "stop") return;
    const ids = new Set(own.map((each) => each.id));
    // One failure instant, one deadline for every token (never a clock read per key).
    const at = this.now();
    const deadline = at + FAILED_SOURCE_HOLD_MS;
    if (how === "failed") this.failedSources.set(plugin, at);
    let held = 0;
    let dropped = 0;
    for (const stage of [this.keysInForce, this.keysPending]) {
      if (!stage || (stage.state !== "live" && stage.state !== "pending")) continue;
      const touched: string[] = [];
      const gone: string[] = [];
      for (const { key: { name }, source } of stage.managed) {
        if (!ids.has(source)) continue;
        // Turned off: whoever waits on its renewal hears it now (told the source is off), token or none.
        if (how === "off") for (const done of [...this.keyRenewals.get(name)?.waiting ?? []]) done();
        if (!stage.tokens.has(name)) continue;
        touched.push(name);
        const until = stage.until.get(name);
        if (how === "failed" && until !== undefined) {
          stage.until.set(name, Math.min(until, deadline));
          if (stage === this.keysInForce) held++;
          continue;
        }
        stage.tokens.delete(name);
        stage.until.delete(name);
        gone.push(name);
        if (stage === this.keysInForce) dropped++;
      }
      // In force: its expiries watched again and its files written once, then each withdrawn token said and told.
      if (stage.state !== "live" || !touched.length) continue;
      for (const name of touched) this.watchKeyExpiry(stage, name);
      this.writeKeysSafely(stage);
      for (const name of gone) { this.keyLog(how === "off" ? tokenWithdrawnOff(name) : tokenWithdrawn(name)); this.deps.changed?.(name, false); }
    }
    if (!held && !dropped) return;
    const label = own[0]!.plugin!.label;
    const words = how === "off"
      ? "turned off: the tokens of its keys' sign-ins were withdrawn"
      : `not working: the tokens of its keys' sign-ins are kept until they run out, at most ${FAILED_SOURCE_HOLD_MS / 3_600_000} hours${dropped ? " (those with no end were withdrawn)" : ""}; turn it on again to renew them`;
    try { this.deps.log.warn(`plugin ${label}: ${words}`); } catch { /* never the protocol's failure */ }
  }


  /**
   * What the gateway may do with the secret in gateway file `file` (`TokenOutlook`), asked before it reads the file: ended
   * when its source isn't available (off, failed, not this workspace's account; `elsewhere`, a host it gives no values
   * for); `none` when nothing is staged for it now, or it is no source's secret the rules in force name (a file left
   * behind, its deletion failed, is not used), and, while a renewal is under way, what settles once it is over, a value
   * comes, or `signal` aborts.
   */
  outlook(file: string, signal?: AbortSignal, binding?: string, value?: string): { ended: true | "source-off" | "source-failed"; label?: string; elsewhere?: true } | { moved: true } | { renewal?: Promise<void>; none?: true; life?: string; checking?: true } {
    // A key's file (a sign-in's token): asked before what the gateway found in it (`value`; none: empty) is used; for a
    // stored source's key, `binding` is the life the request was first vetted under (`life` in that answer).
    const key = keyOfSecret(file);
    if (key !== undefined) return this.keyOutlook(key, signal, value, binding);
    // A host of the secret's its source gives no values for: refused there, whatever the source has.
    if (isUnfilledSecret(file)) return { ended: true, elsewhere: true };
    const entry = this.live.get(file);
    // A managed file the rules in force don't name as a source's: nothing staged for it, so no file of it is used.
    if (!entry) return { none: true };
    if (entry.key === undefined || entry.plugin === undefined || this.withdrawn.has(entry.plugin)) return { ended: true };
    // A rule of another binding than the one in force (the secret moved to another account, the account replaced, the
    // workspace made again under its name; a request held across that): ended, never served what the file holds now.
    if (binding !== entry.binding) return { ended: true };
    // The rule in force bound to the account as it is settled now, asked at this very request (never a binding cached at
    // the last apply; equal file contents never skip it): an account changing, unsettled, removed and added again, or a
    // rule committed while it was pending gets nothing until a binding for its settled revision is in force.
    if (this.deps.binding && entry.account !== undefined && entry.source !== undefined && entry.house !== undefined && entry.secret !== undefined) {
      let now: string | undefined;
      try { now = this.deps.binding({ plugin: entry.plugin, id: entry.source }, entry.house, entry.secret, entry.account); } catch { now = undefined; }
      if (now === undefined || now !== entry.binding) return { none: true };
    }
    // A value is staged for this binding: the file is used while it holds that value, or an earlier one of this same
    // binding and epoch not expired yet (a write of the new one failing meanwhile). An expired file, or one from before
    // its account was replaced (its key, its narrowing), is never read: as if none, while the write is retried.
    const staged = this.current(entry);
    const disk = this.onDisk.get(file);
    if (staged && disk && (disk.value === staged.value || (disk.binding === staged.binding && disk.epoch === (this.epochs.get(entry.scope ?? "") ?? 0) && (disk.until === undefined || disk.until > this.now())))) return {};
    const renewal = this.renewals.get(entry.key);
    if (!renewal || signal?.aborted) return { none: true };
    return {
      none: true,
      renewal: new Promise<void>((done) => {
        const finish = () => { renewal.waiting.delete(finish); signal?.removeEventListener("abort", finish); done(); };
        renewal.waiting.add(finish);
        signal?.addEventListener("abort", finish, { once: true });
      }),
    };
  }

  /**
   * The values staged now, one per ref: what a bot's events and the web chat mask, beside the sign-ins' live tokens (the
   * owner's log has every one it was told as well, `seen`).
   */
  values(): string[] { return [...this.staged.values()].map((each) => each.value); }

  /** What the last reload found wrong with the sources' secrets, one line each, for `house doctor`. */
  warnings(): string[] { return [...this.problems, ...this.writeProblems.values(), ...this.keyWriteProblems.values()]; }

  /** Household stops: no publication counts any more, the key sources stopped, its timers cleared, whoever waits let go. */
  stop(): void {
    this.stopped = true;
    for (const staged of this.staged.values()) this.clearTimer(staged.timer);
    for (const retry of this.writeRetries.values()) this.clearTimer(retry.handle);
    this.writeRetries.clear();
    this.onDisk.clear();
    for (const key of [...this.renewals.keys()]) this.settle(key, true);
    for (const source of this.keySources()) { try { source.stop(); } catch { /* the others still stop */ } }
    for (const renewal of this.keyRenewals.values()) for (const done of [...renewal.waiting]) done();
    this.keyRenewals.clear();
    this.handoffs.clear();
    for (const timer of this.keysInForce?.expiries.values() ?? []) this.clearTimer(timer);
    if (this.keyWriteRetry) this.clearTimer(this.keyWriteRetry.handle);
    this.hushed();
    for (const generation of [...this.outcomes.keys()]) this.decide(generation, false);
  }
}
