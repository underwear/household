import type { House } from "../core/household";
import { timerMs } from "../core/clock";
import { HouseholdError } from "../core/errors";
import { sameEndpoint, type Endpoint } from "../core/network-policy";
import type { CredentialSourceContribution, DescribedCredentialSource, PluginState, SourceOut, SourceRef } from "../core/plugin";
import { refKey, sourceMarker, sourceRefOf, sourceValueProblem } from "../core/secret-sources";
import { formatHosts, isSourceManaged, secretHost, type Secret } from "../core/secrets";
import { removeSecret, writeSecrets } from "../infra/secrets";
import { isUnfilledSecret, ownSecret, type PetKeys } from "./gateway";

/*
 * The values of workspace secrets a plugin's credential source keeps (p4-design.md §5.2), as the gateway fills them in:
 * the `SubscriptionKeys` pattern for owner secrets.
 * - Prepare (each reload): each secret whose value is a source's marker is resolved in its own workspace (the account
 *   must be one the source lists there; its hosts are those the source may fill too, and on its others its placeholder
 *   is refused); each source that is on is told what to keep, with a new generation and that generation's `out`, which
 *   is superseded from the next prepare on.
 * - Publications are staged (the latest per ref, redacted from then on); the apply takes the staged value of a secret,
 *   never its marker, and a file is absent until a value comes. One between reloads writes its own file at once.
 * - Commit takes what is staged as of the commit (N4), so a value published meanwhile is never overwritten by an older one.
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
  /** Where its lines go (fixed words, never a value). */
  log: { info(text: string): void; warn(text: string): void };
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
}

/** What the apply takes for a source's secret (`petKeys`): its value staged now (none: no file), and the hosts it may go to. */
export interface SourcedSecrets {
  /** `binding`: what the secret's gateway rules carry (`CredentialRule.binding`), and its outlook is asked with. */
  of(house: string, name: string): { value?: string; hosts: readonly Endpoint[]; binding?: string } | undefined;
}

/** One reload's resolution of the sources' secrets: what its credentials are made with, then committed or dropped. */
export interface SourceStage extends SourcedSecrets {
  /** The gateway now has `published` (its rules name the files of the secrets it fills): those files follow what is staged. */
  commit(published: PetKeys): void;
}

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
  private readonly renewals = new Map<string, { underway: Promise<void>; waiting: Set<() => void> }>();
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

  constructor(private readonly deps: SourceValuesDeps) {}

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
   * (`keep`, a new generation): those some agent about to be placed holds (`uses`; none given: every one). What this
   * reload's credentials take (`of`), and its commit.
   */
  prepare(houses: readonly Pick<House, "name" | "secrets">[], uses: (house: string, secret: string) => boolean = () => true, identities?: ReadonlyMap<string, string>): SourceStage {
    const generation = ++this.generation;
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
      const out = this.outFor(provider, generation, handed, bindings);
      try {
        const result: unknown = provider.run("keep", () => provider.contribution!.keep(generation, Object.freeze(handed.map((ref) => Object.freeze({ ...ref }))), out));
        if (result && typeof (result as { then?: unknown }).then === "function") (result as Promise<unknown>).then(undefined, () => {});
      } catch {
        this.once(`credential source ${provider.label}: could not be told what to keep; its secrets get no new value until a reload tells it again`);
      }
    }
    return {
      of: (house, name) => {
        const entry = resolved.get(`${house}\n${name}`);
        if (!entry) return undefined;
        // Only a value published for this very binding is staged into the apply.
        const value = entry.key === undefined ? undefined : this.current(entry)?.value;
        return { ...(value === undefined ? {} : { value }), hosts: entry.hosts, ...(entry.binding === undefined ? {} : { binding: entry.binding }) };
      },
      commit: (published) => this.commit(generation, resolved, problems, published),
    };
  }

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
  private outFor(provider: SourceProvider, generation: number, handed: readonly SourceRef[], bindings: ReadonlyMap<string, string>): SourceOut {
    const keys = new Set(handed.map((ref) => refKey(provider.id, ref)));
    const born = provider.generation;
    const ignored = (why: string) => this.once(`credential source ${provider.label}: what it gave was ignored: ${why}`);
    const check = (raw: unknown): { key: string; at: string } | undefined => {
      if (this.stopped) return undefined;
      // Superseded as soon as a later reload has asked again (its prepare), committed or not (§5.2).
      if (generation < this.generation) { ignored("a later reload asked it again"); return undefined; }
      const now = this.providers().find((each) => each.id === provider.id && each.plugin === provider.plugin);
      if (!now?.active || now.generation !== born || this.withdrawn.has(provider.plugin)) { ignored("its run is over"); return undefined; }
      const ref = sourceRefOf(raw);
      const key = ref && refKey(provider.id, ref);
      if (!ref || !key || !keys.has(key)) { ignored("it was not asked to keep a value for that secret"); return undefined; }
      return { key, at: `${ref.house}/${ref.secret}` };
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
        this.stage(found.key, { value, plugin: provider.plugin, label: provider.label, at: found.at, ...(binding === undefined ? {} : { binding }), epoch: this.epochs.get(scopeOf(provider, raw.house, raw.account)) ?? 0 }, until);
      },
      withdraw: (raw: SourceRef) => {
        const found = check(raw);
        if (found) this.drop(found.key, sourceValueWithdrawn);
      },
      renewing: (raw: SourceRef, underway: Promise<void> | undefined) => {
        const found = check(raw);
        if (!found) return;
        if (!underway || typeof (underway as { then?: unknown }).then !== "function") { this.settle(found.key, true); return; }
        const renewal = this.renewals.get(found.key) ?? { underway, waiting: new Set<() => void>() };
        renewal.underway = underway;
        this.renewals.set(found.key, renewal);
        const over = () => { if (this.renewals.get(found.key)?.underway === underway) this.settle(found.key, true); };
        Promise.resolve(underway).then(over, over);
      },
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

  private commit(generation: number, resolved: ReadonlyMap<string, Resolved>, problems: readonly string[], published: PetKeys): void {
    // A later reload's commit is in force already: this one's resolution is not what the gateway follows.
    if (generation < this.committed) return;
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
  }

  /**
   * What the gateway may do with the secret in gateway file `file` (`TokenOutlook`), asked before it reads the file: ended
   * when its source isn't available (off, failed, not this workspace's account; `elsewhere`, a host it gives no values
   * for); `none` when nothing is staged for it now, or it is no source's secret the rules in force name (a file left
   * behind, its deletion failed, is not used), and, while a renewal is under way, what settles once it is over, a value
   * comes, or `signal` aborts.
   */
  outlook(file: string, signal?: AbortSignal, binding?: string): { ended: true; elsewhere?: true } | { renewal?: Promise<void>; none?: true } {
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
  warnings(): string[] { return [...this.problems, ...this.writeProblems.values()]; }

  /** Household stops: no publication counts any more, its timers cleared, whoever waits let go. */
  stop(): void {
    this.stopped = true;
    for (const staged of this.staged.values()) this.clearTimer(staged.timer);
    for (const retry of this.writeRetries.values()) this.clearTimer(retry.handle);
    this.writeRetries.clear();
    this.onDisk.clear();
    for (const key of [...this.renewals.keys()]) this.settle(key, true);
  }
}
