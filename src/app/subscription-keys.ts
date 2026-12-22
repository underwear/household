import type { AgentKey } from "../core/keys";
import { subscriptionMarker } from "../core/agent";
import { writeSecrets } from "../infra/secrets";
import type { PlacedPet } from "./agents";
import { keySecret } from "./gateway";
import { petKeys } from "./keys";
import type { House } from "../core/household";

/** What a keeper is given: the keys naming its harness's sign-ins that bots run on, and where their tokens go. */
export interface KeeperOptions {
  keys: AgentKey[];
  /** A key's current token for the gateway; undefined when it has none any more. */
  onToken(name: string, token: string | undefined): void | Promise<void>;
  /** Fixed text only, never what the provider or the harness said. */
  log?(text: string): void;
}
/** Keeps a harness's sign-ins' tokens fresh, the first ones ready when it resolves, until it is stopped. */
export type Keeper = (options: KeeperOptions) => Promise<{ stop(): void }>;

/** A reload stages credentials before publishing policy; failed reloads keep the previous watcher. */
export class SubscriptionKeys {
  private current?: { stop(): void };
  /** The tokens the committed keepers publish now, by key: kept current as they republish. */
  private live = new Map<string, string>();

  constructor(
    private readonly directory: string,
    private readonly log: (text: string) => void,
    /** By harness name, the keeper of its sign-ins; a harness with none: its keys stay without a token. */
    private readonly keepers: ReadonlyMap<string, Keeper>,
  ) {}

  /**
   * Stages the sign-ins' keepers for the bots about to be published (`placed`) and takes one snapshot of their tokens
   * (`tokens`, by key): what the caller decides readiness by (`readiness`), and what the credentials it publishes for
   * the bots it found ready are made of (`credentials`), so the two never disagree. A keeper that fails leaves its keys
   * without a token (their bots unready), never the others'.
   */
  async prepare(placed: readonly PlacedPet[], keys: AgentKey[], houses: readonly Pick<House, "name" | "secrets">[] = []) {
    // Each key a bot runs on that names a sign-in, by the harness whose marker it is (the bot's own).
    const byHarness = new Map<string, AgentKey[]>();
    for (const key of keys) {
      const harness = placed.find((pet) => pet.key === key.name && subscriptionMarker(pet.agent, key.value))?.agent.name;
      if (harness) byHarness.set(harness, [...(byHarness.get(harness) ?? []), key]);
    }
    const tokens = new Map<string, string>();
    let active = false;
    const managed = [...byHarness.values()].flat();
    const publish = () => writeSecrets(this.directory, Object.fromEntries(managed.map(({ name }) => [keySecret(name), tokens.get(name) ?? ""])));
    const onToken = (name: string, token: string | undefined) => {
      if (token) tokens.set(name, token);
      else tokens.delete(name);
      if (active) publish();
    };
    const started: { stop(): void }[] = [];
    const next = { stop() { for (const keeper of started) keeper.stop(); } };
    for (const [harness, keeper] of this.keepers) {
      const own = byHarness.get(harness);
      if (!own?.length) continue;
      try { started.push(await keeper({ keys: own, log: this.log, onToken })); }
      catch {
        // Fixed words: what a keeper says may quote a store.
        this.log(`the sign-ins of harness ${harness} could not be checked; their bots wait for the next reload`);
        for (const { name } of own) tokens.delete(name);
      }
    }
    const snapshot: ReadonlyMap<string, string> = new Map(tokens);
    return {
      tokens: snapshot,
      /** The gateway's credentials for the bots found ready, from the snapshot. */
      credentials: (ready: PlacedPet[]) => petKeys(ready, keys, snapshot, houses),
      commit: () => {
        this.current?.stop();
        this.current = next;
        this.live = tokens;
        active = true;
        if (managed.length) publish(); // includes any refresh completed while policy was being applied
      },
      cancel: () => next.stop(),
    };
  }

  stop(): void { this.current?.stop(); }

  /** The live tokens of the sign-ins bots run on, as the gateway puts them in: what a log must never quote. */
  tokens(): string[] { return [...this.live.values()]; }
}
