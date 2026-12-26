import type { AgentKey } from "../core/keys";
import { sourceUseOf } from "../core/agent";
import { writeSecrets } from "../infra/secrets";
import type { PlacedPet } from "./agents";
import { keySecret } from "./gateway";
import { petKeys } from "./keys";
import type { House } from "../core/household";
import type { Keeper } from "../core/credential-source";
import type { SourcedSecrets } from "./source-values";

/** A credential source's keeper (`LiveCredentialSource.refresh`): given its keys bots run on, it publishes their tokens. */
export type { Keeper, KeeperOptions } from "../core/credential-source";

/** What the log says when key `key`'s token goes: fixed words, never the token. */
export const tokenWithdrawn = (key: string) => `key ${key}: token withdrawn: bots on key ${key} get no answers until it is renewed or signed in again`;

/** A reload stages credentials before publishing policy; failed reloads keep the previous watcher. */
export class SubscriptionKeys {
  private current?: { stop(): void };
  /** The tokens the committed keepers publish now, by key: kept current as they republish. */
  private live = new Map<string, string>();
  /** By key, the renewals under way (`KeeperOptions.renewing`), and who waits for their outcome. */
  private readonly renewals = new Map<string, { count: number; waiting: Set<() => void> }>();
  /** The keys whose sign-in ended (`KeeperOptions.ended`): no token comes until one is published again. */
  private readonly ended = new Set<string>();
  /** Who waits for no renewal of any key to be under way (`settled`). */
  private readonly quiet = new Set<() => void>();
  /** Whether a keeper may start a renewal (`KeeperOptions.mayRenew`): no longer once a stop has begun. */
  private renewalsOpen = true;

  constructor(
    private readonly directory: string,
    private readonly log: (text: string) => void,
    /**
     * By harness name, the keeper of its sign-ins (its credential source's, `keepersOf`); a harness with none: no
     * source keeps its keys, which stay without a token, their hosts closed.
     */
    private readonly keepers: ReadonlyMap<string, Keeper>,
    /**
     * Told when a key's live token (what the gateway puts in) goes or comes back, after the publication (the gateway
     * already has it so): by its keeper's publication, or by a commit whose new keeper found it otherwise. The daemon's
     * placement follows.
     */
    private readonly changed: (key: string, hasToken: boolean) => void = () => {},
    /**
     * Told each token a keeper publishes, as it comes: the owner's log keeps it out of its lines once it has rotated
     * too (the daemon's `secretMemory`).
     */
    private readonly seen: (token: string) => void = () => {},
  ) {}

  /**
   * Stages the sign-ins' keepers for the bots about to be published (`placed`) and takes one snapshot of their tokens
   * (`tokens`, by key): what the caller decides readiness by (`readiness`), and what the credentials it publishes for
   * the bots it found ready are made of (`credentials`), so the two never disagree. A keeper that fails leaves its keys
   * without a token (their bots unready), never the others'.
   */
  async prepare(placed: readonly PlacedPet[], keys: AgentKey[], houses: readonly Pick<House, "name" | "secrets">[] = [], sourced?: SourcedSecrets) {
    // Each key a bot runs on that names a sign-in, by the harness that accepts the source whose marker it is (the bot's own).
    const byHarness = new Map<string, AgentKey[]>();
    for (const key of keys) {
      const harness = placed.find((pet) => pet.key === key.name && sourceUseOf(pet.agent, key.value))?.agent.name;
      if (harness) byHarness.set(harness, [...(byHarness.get(harness) ?? []), key]);
    }
    const tokens = new Map<string, string>();
    let active = false;
    const managed = [...byHarness.values()].flat();
    const publish = () => writeSecrets(this.directory, Object.fromEntries(managed.map(({ name }) => [keySecret(name), tokens.get(name) ?? ""])));
    const onToken = (name: string, token: string | undefined) => {
      if (token) { try { this.seen(token); } catch { /* the log's memory: never the publication's failure */ } }
      // A keeper a later commit replaced publishes nothing more: the gateway's files are its successor's.
      if (active && this.live !== tokens) return;
      const had = tokens.has(name);
      if (token) tokens.set(name, token);
      else tokens.delete(name);
      if (active) publish();
      if (token) { this.ended.delete(name); this.settle(name); }
      if (!active) return;
      if (had && !token) this.log(tokenWithdrawn(name));
      if (had !== !!token) this.changed(name, !!token);
    };
    const renewing = (name: string, underway: boolean) => {
      if (underway) this.ended.delete(name);
      const renewal = this.renewals.get(name) ?? { count: 0, waiting: new Set<() => void>() };
      renewal.count = Math.max(0, renewal.count + (underway ? 1 : -1));
      this.renewals.set(name, renewal);
      if (renewal.count === 0) this.settle(name);
      if (!this.underway()) this.hushed();
    };
    const started: { stop(): void }[] = [];
    const next = { stop() { for (const keeper of started) keeper.stop(); } };
    for (const [harness, keeper] of this.keepers) {
      const own = byHarness.get(harness);
      if (!own?.length) continue;
      const ended = (name: string) => { if (!(active && this.live !== tokens) && !tokens.has(name)) this.ended.add(name); };
      try { started.push(await keeper({ keys: own, log: this.log, onToken, renewing, ended, mayRenew: () => this.renewalsOpen })); }
      catch {
        // Fixed words: what a keeper says may quote a store.
        this.log(`the sign-ins of harness ${harness} could not be checked; their bots wait for the next reload`);
        for (const { name } of own) tokens.delete(name);
      }
    }
    const snapshot: ReadonlyMap<string, string> = new Map(tokens);
    return {
      tokens: snapshot,
      /** The gateway's credentials for the bots found ready, from the snapshot (and the secrets' sources' values staged now). */
      credentials: (ready: PlacedPet[]) => petKeys(ready, keys, snapshot, houses, sourced),
      commit: () => {
        this.current?.stop();
        this.current = next;
        const before = this.live;
        this.live = tokens;
        active = true;
        if (managed.length) publish(); // includes any refresh completed while policy was being applied
        // A key whose live token this publication withdraws or brings back (its new keeper found it so): said and told,
        // as for a keeper's publication.
        for (const { name } of managed) {
          if (before.has(name) === tokens.has(name)) continue;
          if (!tokens.has(name)) this.log(tokenWithdrawn(name));
          this.changed(name, tokens.has(name));
        }
      },
      cancel: () => next.stop(),
    };
  }

  stop(): void {
    this.current?.stop();
    for (const name of [...this.renewals.keys()]) this.settle(name);
    this.renewals.clear();
    this.hushed();
  }

  /**
   * No keeper starts a renewal from now on (`KeeperOptions.mayRenew`): a stop closes it first, then waits for the
   * renewals under way (`settled`), so none starts during that wait that nothing would wait for.
   */
  closeRenewals(): void { this.renewalsOpen = false; }

  /**
   * Resolves once no renewal of any key is under way (each one a keeper said started has its outcome), at once when
   * none is: a stop waits for it, as a renewal's new tokens are the only live ones until they are saved. Whatever
   * harness's keeper renews, it says so (`KeeperOptions.renewing`).
   */
  settled(): Promise<void> {
    if (!this.underway()) return Promise.resolve();
    return new Promise<void>((done) => { this.quiet.add(done); });
  }

  private underway(): boolean { return [...this.renewals.values()].some((renewal) => renewal.count > 0); }

  /** Whoever waits for no renewal to be under way hears it. */
  private hushed(): void {
    for (const done of [...this.quiet]) done();
    this.quiet.clear();
  }

  /**
   * Whether sign-in `key`, with no token now, gets one again (`TokenOutlook`): `ended` once its keeper said so (until a
   * renewal starts or a token comes); else, while a renewal is under way, what settles once it has its outcome (or the
   * key a token), or once `signal` aborts (the caller's bound): then it waits no more.
   */
  outlook(key: string, signal?: AbortSignal): { ended: true } | { renewal?: Promise<void> } {
    const renewal = this.renewals.get(key);
    if (!renewal?.count) return this.ended.has(key) ? { ended: true } : {};
    if (signal?.aborted) return {};
    return {
      renewal: new Promise<void>((done) => {
        const finish = () => { renewal.waiting.delete(finish); signal?.removeEventListener("abort", finish); done(); };
        renewal.waiting.add(finish);
        signal?.addEventListener("abort", finish, { once: true });
      }),
    };
  }

  /** Whoever waits on key `key`'s renewal hears it is over. */
  private settle(key: string): void {
    const renewal = this.renewals.get(key);
    if (!renewal) return;
    for (const done of [...renewal.waiting]) done();
    if (renewal.count === 0) this.renewals.delete(key);
  }

  /** Whether sign-in `key`'s keeper said it has ended (until a renewal starts or a token comes): what status says of it. */
  hasEnded(key: string): boolean { return this.ended.has(key); }

  /** Whether sign-in `key` has a live token now, as the gateway puts it in. */
  hasToken(key: string): boolean { return this.live.has(key); }

  /** The live tokens of the sign-ins bots run on, as the gateway puts them in: what a log must never quote. */
  tokens(): string[] { return [...this.live.values()]; }
}
