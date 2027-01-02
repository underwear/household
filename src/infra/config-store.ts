import { z } from "zod";
import { roleOf } from "../core/agent-profile";
import { configInboxSchema, type HouseInbox } from "../core/house-inboxes";
import { legacyKeyUsers, oldScoutSecretWords, oldScoutTies, type ScoutAgent, type ScoutLimits } from "../core/scouts";
import { NEW_WORKSPACE_FEATURES, featureSettingsSchema, houseFeatureSettingsSchema, type FeatureSettings, type HouseFeatures, type KeptSwitch, type PreviewSettings } from "../core/house-features";
import { DEFAULT_WORKSPACE_RESOURCES, budgetProblems, gib, liveBudgetExcess, workspaceResourcesSchema, type ResourceAllocation, type PetResources } from "../core/resources";
import type { SideworkerProfile } from "../core/household";
import { nestingIn, volumeFieldsSchema, volumeNameSchema, volumePathProblem, type Volume, type VolumeFields } from "../core/volumes";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { constants, existsSync, readFileSync } from "node:fs";
import { mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isAlias, isMap, isNode, isScalar, isSeq, Pair, parseDocument, Scalar, type Document } from "yaml";
import { keepLegacyText } from "./legacy-scout-config";
import { normalLifecycle, type PetLifecycle } from "../core/lifecycle";
import { emojiOf } from "../core/emoji";
import { HouseholdError, OwnerError } from "../core/errors";
import { DEFAULT_HARNESS } from "../core/agent";
import { channelKey, joining, kindPlatforms, ownerPlatformNames, type ChannelConfig, type ChannelKinds } from "../core/channels";
import { assertCanAddPet, assertCanCreateHouse, findHouse, sameOwner, type House, type Household, type Owner } from "../core/household";
import { PROVIDERS, type AgentKey, type Provider } from "../core/keys";
import { assertName } from "../core/names";
import { DEFAULT_SECRET_HEADER, isSourceManaged, KEY_MOVED, SECRET_MOVED, secretMoves, type Secret } from "../core/secrets";
import { sourceMarkerOf, typedSourceProblem } from "../core/secret-sources";
import { allowEntryError, formatAllowEntry, parseAllowEntry, parseEndpoint, sameEndpoint, type AllowEntry } from "../core/network-policy";
import { workspaceProblems, type MessengerBots } from "../core/workspace-problems";
import { ConfigInvalid, issuesText, ownerIdOf, parseHousehold, problemsInvalid, unknownKindIssue, sideworkerProfilesSchema, scoutLimitsSchema, scoutAgentSchema, configSchemas, type ConfigSchemas } from "./config-schema";
import { withFileLock } from "./file-lock";
import { canonicalConfigPath, countFileOf, nextConfigCount, readConfigCount, readConfigCountAsync } from "./config-count";
import { CONFIG_MIGRATIONS, CONFIG_VERSION, type ConfigMigration } from "./config-migrations";
import { configVersionOf, ownVersion, setConfigVersion, setIn, unshared } from "./yaml-doc";
import type { ConfigPart } from "../core/config-parts";

/** An edit named something the config does not have: a house, a pet, a channel. */
export class NotFoundError extends HouseholdError {}
/** An edit that would make an old scout's capability key name a secret that is gone or that bots get: done only once confirmed. */
export class OldScoutsConfirm extends HouseholdError {}
/** A read of household.yaml that can't tell what it holds (`ConfigStore.conclusiveKeys`): missing, blank, not a file, unreadable. */
export class Indeterminate extends HouseholdError {
  constructor(path: string, why: string) { super(`${path} can't be read to tell which keys it has (${why})`); }
}
/**
 * A channel an edit named by its id is of a config written since (`ConfigStore.revisionOf`): what the caller showed is
 * out of date, and it shows it again (the admin's page, onboarding's choice of channel), never another channel taken.
 */
export class StaleChannel extends NotFoundError {}
/** A save of a part of the config made from a view of it older than what the config holds now (`EditOptions.seen`). */
export class ChangedSince extends HouseholdError {}

/** A part's revision as a save gives it back (`ConfigStore.partRevision`): "none" for a part there was none of. */
export const partRevisionSchema = z.string().regex(/^(none|[0-9a-f]{16})$/, "revision: the one shown with what you looked at");

/**
 * What an edit writes, as digests (sha256, hex) of the whole config text: `before` it, and `after` (what it writes).
 * The file's digest later (`ConfigStore.digest`) says whether that edit is what the file holds, the text it replaced,
 * or neither (edited since).
 */
export interface ConfigEvidence { before: string; after: string }
/** A digest of config text, as `ConfigEvidence` has them; the text of no file is "". */
export const configDigest = (text: string) => createHash("sha256").update(text).digest("hex");
/**
 * An edit's hooks: `beforeWrite` with its evidence once it is checked, just before its text is written (throwing stops
 * it; its write count and the file may still refuse it after); `publishing` once nothing can refuse it any more, right
 * before the rename that can publish its text (a failure before it left household.yaml as it was: the count refused, the
 * lock, a check, the temporary file); `afterWrite` once that text is written for good, still under the config's lock
 * (throwing fails the call, though the edit is written: the caller tells the two apart).
 */
export interface EditOptions {
  beforeWrite?(evidence: ConfigEvidence): void; publishing?(): void; afterWrite?(): void;
  /**
   * Asked under the file's lock with the config as it is now (after any edit that committed first), before the change:
   * a problem refuses the edit, nothing written. What a caller's stronger rule needs of the very config it edits.
   */
  precondition?(household: Household): Promise<string | undefined> | string | undefined;
  /**
   * What a key add carries to the key guards (`guardKeys`), opaque here: a sign-in commit's own add passes its name's
   * fence by it (p68-design.md §3.1's private permit).
   */
  permit?: unknown;
  /**
   * The part the edit replaces as the caller saw it: its revision then (`ConfigStore.partRevision`). Checked under the
   * file's lock with the config as it is now: a part that holds anything else refuses the edit (`ChangedSince`), nothing
   * written. None given: not checked (an older client's save).
   */
  seen?: { part: ConfigPart; revision: string | undefined };
  /**
   * Once the edit passed every check (its `seen` among them) and is to be written, under the file's lock: what must be
   * there before it is (a new folder a volume shares). Throwing stops it, nothing written; nothing is asked of an edit
   * refused, so a refused one leaves nothing made.
   */
  accepted?(): Promise<void>;
}

/** A pet's settings as an edit gives them: a field left out stays as it is; null, "" or no aliases removes it. */
export interface PetFields {
  cpus?: number | null;
  memoryMiB?: number | null;
  enabled?: boolean;
  environment?: PetEnvironmentFields | null;
  /** Its scheduled restarts; null removes them. */
  lifecycle?: PetLifecycle | null;
  title?: string | null;
  emoji?: string | null;
  aliases?: string[] | null;
  agent?: string | null;
  model?: string | null;
  /** Explicit reasoning effort; null restores the native default. */
  reasoningEffort?: string | null;
  /** Its permission mode (one of its agent's). */
  mode?: string | null;
  /** Its agent's own settings: a key left out stays as it is; null or "" removes one; null for the whole map removes them all. */
  settings?: Record<string, string | null> | null;
  /** The key it runs on (by name): every pet names one. */
  key?: string | null;
  /** Where Household's posts that belong to no conversation go (`Pet.home`): `web` or a channel's chat; null: the default. */
  home?: string | null;
}

/** Omitted setup stays as it is; null or an empty string removes it. Script whitespace is significant. */
export interface PetEnvironmentFields {
  setup?: string | null;
  onStart?: string | null;
}

/** A key's settings as an edit gives them: a field left out stays as it is; null or "" removes the note. */
export interface KeyFields {
  provider?: string;
  value?: string;
  note?: string | null;
  /** The houses whose pets may run on it; null or none: every house. */
  houses?: string[] | null;
  /** A subscription's: keep sending past its allowance (billed apart); false or null: refuse (the default). */
  allowOverage?: boolean | null;
}

/** An owner's secret as a form or the CLI gives it (core/secrets.ts); null removes an optional field. */
/** Why a secret may not take variable `env` because of a harness, in plain words naming it (`harnessVariableWords`), or undefined. */
export type VariableProblem = (env: string) => string | undefined;

export interface SecretFields {
  /** Hidden from bots from the start (a new secret's only: `setSecretHidden` changes it after), in the same edit. */
  hidden?: boolean;
  value?: string;
  hosts?: string[];
  header?: string | null;
  env?: string;
  note?: string | null;
}

/** Another channel of the house changed in the same edit (its bot's new token, say). */
/**
 * Another channel an edit changes too: by its id as the caller read it (`channelRef`), taken before anything it waited
 * on, so one changed meanwhile is refused, never overwritten; `chat`: what it is called in what is said of it.
 */
export interface AlsoChannel {
  id: string;
  chat: string;
  fields: ChannelFields;
}

/**
 * A channel's settings as an edit gives them: a field left out stays as it is; null or "" removes `name` or
 * `default`. Its chat is what names it: a channel of another chat is another channel (removed, then added).
 */
export interface ChannelFields {
  name?: string | null;
  pets?: string[];
  default?: string | null;
  /** General's messages forwarded to the default bot's thread; null removes it (off). */
  forwardGeneral?: boolean | null;
  /** Its kind's own fields (Telegram's `bot`, `chat`): strings, checked by the config's rules. */
  [own: string]: string | string[] | boolean | null | undefined;
}

/** What of a workspace the budget rule reads: its budget, and its bots' sizes and whether each is on. */
const budgetInputs = (house: House) => [house.resources ?? null, house.pets.map(({ name, enabled, cpus, memoryMiB }) => [name, enabled !== false, cpus ?? null, memoryMiB ?? null])];

/**
 * What admits writes of a config file (a store's `gate`): `admit` is asked right before a write, under the config's lock,
 * with the file's canonical path; it throws to refuse it, or resolves to what to call once the write landed or failed
 * (so a scope that ends waits for the writes it admitted).
 */
export interface WriteGate {
  admit(path: string): WriteTicket;
}

/** A write admitted by a gate: checked again right before it is published, and handed back once it landed or failed. */
/** A key guard (`ConfigStore.guardKeys`): words refuse the add; a function is held until the edit's outcome. */
export type KeyGuard = (name: string, permit?: unknown) => string | (() => void) | undefined;

export interface WriteTicket {
  /** Throws unless the write may still be published (the gate's lock still its holder's). */
  publish(): void;
  done(): void;
}

/** An edit made of several (`ConfigStore.inOneEdit`): one document changed step by step, written once at its end. */
interface Session {
  doc: Document;
  household: Household;
  /** The config's write count when it began: what each step's household is noted with (its ids good within it). */
  count: number;
  before: ((evidence: ConfigEvidence) => void)[];
  /** Its steps' `accepted` hooks: run once the whole edit is to be written (none when a later step refused it). */
  accepted: (() => Promise<void>)[];
  publishing: (() => void)[];
  after: (() => void)[];
  /** What the key guards hold until the whole edit's outcome (`guardKeys`): let go once it is over, however it ended. */
  releases: (() => void)[];
}

/**
 * household.yaml is the source of truth; the CLI and the daemon's web UI are its editors.
 * Edits go through the yaml Document API so hand-written comments and ordering survive, one at a time
 * (a lock file next to the config), so two editors never lose each other's change. Each edit resolves to the
 * household it wrote, written whole (a temp file renamed over it), so a reader never sees half of it. `check`
 * finds what the schema cannot tell (the app's: a pet's agent or model unknown), one line each: an edit that adds
 * such a problem is not written; one already there (typed in by hand) does not stop loading or other edits, so
 * the web UI still shows the house and can fix it (the daemon's reload refuses it).
 */
export class ConfigStore {
  /** Told every config this store writes, under its lock, before the lock goes (`onWrite`). */
  private readonly written: ((household: Household) => void)[] = [];
  /** Asked before a workspace is created, under the config's lock, in the edit that creates it (`onCreate`). */
  private readonly creating: ((name: string) => void)[] = [];
  /** Asked before a key is added, under the config's lock, in the edit that adds it (`guardKeys`): words refuse it. */
  private readonly keyGuards = new Set<KeyGuard>();
  /** Set only on the store an `inOneEdit` hands its work: its edits change that one document. */
  private session?: Session;

  /**
   * `kinds`: the channel kinds whose adapters read their channels' own fields (the registry's, `knownChannelKinds`), asked
   * each time a config is read or written; a channel of any other kind is kept as written, unavailable. `check`: what the schema cannot tell (the app's).
   * `reservedEnv`: the environment variable name prefixes the harnesses keep for themselves (`envProblem`), which no
   * secret or capability key may take: required, so no store forgets them (the app's `householdConfig` gives the
   * harnesses'; a test that needs none passes `[]`).
   * `allocations`: what runs in a workspace besides its configured bots (the daemon's sideworkers and scout runs, with
   * their names: core/agent-records.ts `workspaceAllocations`), for an edit's checks; none: nothing does.
   */
  /** Its channels' ids, under a key of its own (`channelIds`). */
  private readonly ids = channelIds(randomBytes(32));
  /** Its owners' ids, under a key of their own (`ownerRef`). */
  private readonly ownerIds = channelIds(randomBytes(32));
  /** The revision of each household this store read or wrote (`revisionOf`). */
  private readonly revisions = new WeakMap<Household, string>();
  /** What its parts' revisions are keyed by (`partRevision`). */
  private readonly partKey = randomBytes(32);

  constructor(
    private readonly path: string,
    private readonly kinds: () => ChannelKinds,
    readonly reservedEnv: readonly string[],
    private readonly check: (household: Household) => string[] = () => [],
    private readonly allocations?: (house: string) => ResourceAllocation[],
    /** Awaited before every edit, before `check` runs: what the check reads is ready then (the CLI's one plugin read). */
    private readonly prepare?: () => Promise<unknown>,
    /**
     * What admits each write of the file (`WriteGate`): none, every write (the daemon's store, tests'). The CLI's stores
     * have one: its default store admits none, and the one an offline edit holds admits writes only while it holds the
     * daemon's lock (app/config-writes.ts).
     */
    private readonly gate?: WriteGate,
    /**
     * How messenger bots are told apart (a registry's, with the kinds `kinds` gives): what weighs an inbox on a bot that
     * already has a reader (`workspaceProblems`). None: not weighed (a store that only reads, or a test's).
     */
    private readonly bots?: MessengerBots,
  ) { this.schemas = configSchemas(reservedEnv); }

  /** The schemas it checks a config and a capability with, for its `reservedEnv`. */
  readonly schemas: ConfigSchemas;

  /**
   * A config's revision: how many writes the file has had from any store (`writeCount`, the daemon's, the CLI's, an
   * offline one's alike) and the digest of the text it was read from or written as. Any write through a store gives
   * another, the same bytes written again included (the count moved). A hand edit that puts back the very bytes an id
   * was given for, with no store writing meanwhile, leaves that id good: it names the same channel of the same text.
   * Only a household this store read or wrote has one: a copy derived from it (`Sideworkers.expanded`) must never be
   * passed here; one is refused as out of date, never guessed.
   */
  private revisionOf(household: Household): string {
    const revision = this.revisions.get(household);
    if (revision === undefined) throw new StaleChannel("the page is out of date (Household restarted, or its config changed since): look again");
    return revision;
  }

  /** The revision of one part of a config (`ConfigPart.of` of a household this store read or wrote): `valueRevision`. */
  partRevision(part: ConfigPart, household: Household): string {
    return this.valueRevision(part, part.of(household));
  }

  /**
   * The revision of `value` as part `part` (what a page shows of it, read from the config or from what was last applied):
   * "none" for none, else an HMAC under this store's own key of the part's identity and the value together. Keyed, it
   * tells nothing of what the part holds (an inbox's password), and the same value in two parts never gives the same
   * one; this store's alone, a revision shown before a restart reads as changed after it (looked at again). A value
   * with a YAML alias inside what it names (a plugin's opaque field) is read with that loop marked, never refused.
   */
  valueRevision(part: ConfigPart, value: unknown): string {
    if (value === undefined || value === null) return "none";
    return createHmac("sha256", this.partKey).update(`${JSON.stringify(part.id)}\n${digestInput(value)}`).digest("hex").slice(0, 16);
  }

  /** Refuses an edit whose part (`EditOptions.seen`) holds anything else in `household` than what its caller saw. */
  private assertSeen(household: Household, seen: EditOptions["seen"]): void {
    if (!seen || seen.revision === undefined || this.partRevision(seen.part, household) === seen.revision) return;
    const what = seen.part.what;
    throw new ChangedSince(`${what.charAt(0).toUpperCase()}${what.slice(1)} changed since you looked (another change, or Household restarted): nothing was saved. Look at it again, then make your change.`);
  }

  /** Notes `household` as read from, or written as, `text`, after `count` writes of the file. */
  private noted(household: Household, text: string, count: number): Household {
    this.revisions.set(household, `${count}\0${configDigest(text)}`);
    return household;
  }

  /**
   * Where every store keeps how many writes the file has had: beside it, as its lock is, so every writer of this file
   * shares one count, whatever state dir (or none: an export, an import) it was made with. Beside the file itself:
   * a store given a link to it and one given the file count (and lock) as one (`canonicalPath`).
   */
  private get countFile(): string {
    return countFileOf(this.path);
  }

  /**
   * The file itself, a link to it followed (and a link to its folder): what its lock and its write count are named by,
   * so stores given different paths to one file (`~/.config/household/household.yaml` a link to a file elsewhere) take
   * one lock and count one revision. Writing still goes through the path given (`writeWhole` follows it).
   */
  private canonicalPath(): string {
    return canonicalConfigPath(this.path);
  }

  /** How many writes the file has had (`countFile`); 0 before any. A damaged count refuses (infra/config-count.ts). */
  private async writeCount(): Promise<number> {
    return readConfigCountAsync(this.path);
  }

  /** One more write of the file, counted before it is made (under the config's lock): an id given before is stale either way. */
  private async countWrite(): Promise<number> {
    const count = nextConfigCount(this.path, await this.writeCount());
    // Its folder is the config's: the config's own write syncs it right after, and says a failure then.
    await writeWhole(this.countFile, `${count}\n`);
    return count;
  }

  /**
   * The id of the channel at `index` of house `house` in `household` (one this store read or wrote): what its edits
   * name it by, good until the config is written again (`channelIds`).
   */
  channelRef(household: Household, house: string, index: number): string {
    return this.ids.ref(this.revisionOf(household), house, index);
  }

  /**
   * The id of the owner at `index` of house `house`'s owners in `household` (one this store read or wrote), as a channel's
   * (`channelRef`): good until the config is written again, and holding nothing of the owner. What the admin removes an
   * owner by, whatever its platform's name is (one this build does not have may be anything).
   */
  ownerRef(household: Household, house: string, index: number): string {
    return this.ownerIds.ref(this.revisionOf(household), house, index);
  }

  /**
   * Removes the owner of the house its id names (`ownerRef`), resolved under the config's lock: one of a config written
   * since is refused, never another owner taken for it. Resolves to the household written and the owner removed.
   */
  async removeOwnerByRef(house: string, ref: string): Promise<{ household: Household; removed: Owner; index: number }> {
    let removed: Owner | undefined;
    let at = -1;
    const household = await this.edit((doc, read) => {
      const owners = knownHouse(read, house).people.owners;
      const given = ref.trim(), index = Number(given.split(".")[0]);
      const owner = /^\d+\.[0-9a-f]{16}$/.test(given) ? owners[index] : undefined;
      if (!owner || this.ownerRef(read, house, index) !== given) throw new StaleChannel("the page is out of date (Household restarted, or its config changed since): look again");
      const path = ["houses", house, "people", "owners", owner.platform];
      ownerList(doc, path);
      removeOwnerItem(doc, path, owner.id);
      [removed, at] = [owner, index];
    });
    return { household, removed: removed!, index: at };
  }

  /**
   * Where the channel another edit names (`AlsoChannel`) is: the one its id names, as it was read (its token as it
   * was), and one this build reads; else refused, never another one taken for it nor one changed meanwhile overwritten.
   */
  private alsoIndex(household: Household, house: string, other: AlsoChannel): number {
    const { channels } = knownHouse(household, house);
    const index = Number(other.id.split(".")[0]);
    const channel = channels[index];
    if (!channel || channel.unavailable || this.channelRef(household, house, index) !== other.id) throw new StaleChannel(`workspace '${house}': its channel of chat ${other.chat}, which the new token goes to as well, changed meanwhile: look again and retry`);
    return index;
  }

  /** The house's channel `address` names (its id, or the chat of the one channel this build reads there), in `household`. */
  findChannel(household: Household, house: string, address: string): { index: number; channel: ChannelConfig } {
    return this.ids.find(household, this.revisionOf(household), house, address);
  }

  /**
   * `guard` is asked, under the config's lock, in every edit that adds a key (its name, and the edit's `permit`): words it
   * gives refuse the edit (a removed key's sign-in still being deleted, p6-design.md §4.11; a name another operation
   * fences, p68-design.md §3.1); a function it gives is what it holds until the edit's outcome (its `adding` fence),
   * called once that is known, however it ended. Returns what lets the guard go.
   */
  guardKeys(guard: KeyGuard): () => void {
    this.keyGuards.add(guard);
    return () => { this.keyGuards.delete(guard); };
  }

  /**
   * `listener` hears each config this store writes, as written, still under the config's lock: what it derives
   * from the config (when a credential changed, which token Household generated) follows writes in their order, never
   * an older snapshot. A listener that throws does not undo the write.
   */
  onWrite(listener: (household: Household) => void): void {
    this.written.push(listener);
  }

  /**
   * `check` asked before every workspace this store creates, under the config's lock, in the very edit that creates it:
   * one that throws refuses the creation, nothing written (G2's: a name whose deleted workspace kept credential source
   * accounts). Every creation goes through it, whoever asks (the CLI, setup, the API). Resolves to what takes it back.
   */
  onCreate(check: (name: string) => void): () => void {
    this.creating.push(check);
    return () => { const at = this.creating.indexOf(check); if (at >= 0) this.creating.splice(at, 1); };
  }

  /**
   * `work` admitted by the gate (none: always) before anything of it runs (its preparation, a folder made, a check, a
   * hook): the whole of it, the gate told once it is over however it ended.
   */
  private async admitted<T>(work: (ticket?: WriteTicket) => Promise<T>): Promise<T> {
    const ticket = this.gate?.admit(this.canonicalPath());
    try { return await work(ticket); } finally { ticket?.done(); }
  }

  /** `work` with the config as it is now, under its lock: for what must derive from the current config, never a snapshot. */
  /**
   * `conclusive`: the read can tell a workspace is not there: the file is there, with a workspaces section (a missing or
   * blank file, or a bare `houses:`, parses as none, and is no proof that any is gone).
   */
  async withCurrent<T>(work: (household: Household, read: { conclusive: boolean }) => T): Promise<T> {
    if (this.session) return work(this.session.household, { conclusive: true });
    await mkdir(dirname(this.path), { recursive: true });
    return withFileLock(this.canonicalPath(), async () => {
      const { doc, household, text } = await this.read();
      const houses = text.trim() ? doc.get("houses", true) : undefined;
      return work(household, { conclusive: isMap(houses) });
    });
  }

  /**
   * The workspaces' names household.yaml has now, read at once without the lock and without parsing them (no plugin's
   * code runs): for what only names them (status's orphaned accounts). Undefined when it can't tell (no file, blank,
   * invalid YAML, no workspaces section).
   */
  houseNamesSync(): string[] | undefined {
    const text = existsSync(this.path) ? readFileSync(this.path, "utf8") : "";
    if (!text.trim()) return undefined;
    const doc = parseDocument(text);
    const houses = doc.errors.length ? undefined : doc.get("houses", true);
    return isMap(houses) ? houses.items.map((pair) => String(isScalar(pair.key) ? pair.key.value : pair.key)) : undefined;
  }

  /**
   * The config, read at once without the lock: an edit is written whole (a temp file renamed over it), so this never
   * sees half of one. For a check that cannot await (right before a process starts).
   */
  loadSync(): Household {
    const text = existsSync(this.path) ? readFileSync(this.path, "utf8") : "";
    const count = readConfigCount(this.path);
    const doc = parseDocument(text);
    if (doc.errors.length > 0) throw new OwnerError(`invalid YAML in ${this.path}: ${doc.errors[0]!.message.split("\n")[0]}`);
    if (configVersionOf(doc) > CONFIG_VERSION) throw new OwnerError(`${this.path} is from a newer Household`);
    return this.noted(parseHousehold(plainOf(doc, this.path), this.path, this.kinds(), this.schemas), text, count);
  }

  /** The config, read under the lock: never an edit half done. */
  async load(): Promise<Household> {
    if (this.session) return this.session.household; // within one edit: the config as its steps so far made it
    if (!existsSync(dirname(this.path))) return (await this.read()).household;
    return withFileLock(this.canonicalPath(), async () => (await this.read()).household);
  }

  /**
   * Adds or replaces an inbox. `input` may resolve the inbox from the one saved under its name now (none for a new
   * one): it runs under the config's lock, so what it takes of the saved inbox (a kept credential) is the current one,
   * never a stale read.
   */
  /**
   * Renames an inbox (`inboxRenames`): its name, and nothing else of the config names it. Checked under the config's
   * lock against what was planned: the inbox `from` is there and still watches what was planned (`planned`, given its
   * source, checks it by a fingerprint), and no inbox has the name `to`. Done already (`from` gone, `to` there watching
   * that): nothing to do.
   * Anything else (renamed, removed or replaced by hand meanwhile) is refused with what to do, never taken as done.
   */
  async renameInbox(house: string, from: string, to: string, planned: (source: Record<string, unknown>) => boolean): Promise<void> {
    const urlOf = (item: unknown) => { const source = isMap(item) ? item.get("source") : undefined; return (isMap(source) ? source.toJSON() : {}) as Record<string, unknown>; };
    const stop = (what: string) => new HouseholdError(`Household was renaming inbox '${from}' of workspace ${house} to '${to}' (its id was made from what it watches, which bots must not see), but ${what}. Its history and queued events are under '${to}' now: in household.yaml, give that inbox the id '${to}', then start Household again (or restore the backup Household made before migrating).`);
    await this.edit((doc) => {
      const inboxes = doc.getIn(["houses", house, "inboxes"]);
      const items = isSeq(inboxes) ? inboxes.items.filter(isMap) : [];
      const source = items.find((item) => item.get("name") === from), target = items.find((item) => item.get("name") === to);
      if (!source && target && planned(urlOf(target))) return; // renamed already
      if (!source) throw stop(`household.yaml has no inbox '${from}' any more`);
      if (!planned(urlOf(source))) throw stop(`inbox '${from}' watches something else now`);
      if (target) throw stop(`another inbox has the id '${to}'`);
      source.set("name", to);
    });
  }

  /** The config's document as it is now, read only: for planning a migration on what the file holds. */
  async document(): Promise<Document> {
    return (await this.read()).doc;
  }

  async putInbox(house: string, input: HouseInbox | { name: string; resolve(saved: HouseInbox | undefined): HouseInbox }, create = false, options: EditOptions = {}): Promise<Household> {
    return this.edit((doc, household) => {
      const h = knownHouse(household, house);
      const current = h.inboxes ?? [];
      const inbox = configInboxSchema.parse("resolve" in input ? input.resolve(current.find(item => item.name === input.name)) : input);
      const exists = current.some(item => item.name === inbox.name);
      if (create && exists) throw new HouseholdError("An inbox with this name already exists");
      if (!create && !exists) throw new NotFoundError("Inbox not found");
      const channel = h.channels.find(c => c.chat === inbox.channel);
      if (!channel) throw new HouseholdError("Choose a channel in this workspace");
      if (inbox.pets.some(name => !h.pets.some(p => p.name === name && roleOf(p) === "bot") || !channel.pets.includes(name))) throw new HouseholdError("Subscribers must be bots placed in the selected channel");
      setIn(doc, ["houses", house, "inboxes"], doc.createNode(exists ? current.map(i => i.name === inbox.name ? inbox : i) : [...current, inbox]));
    }, false, options);
  }

  /** One pet's subscription to an inbox, from its own page: subscribed or not, and quiet (history only) or woken. */
  async setInboxSubscriber(house: string, name: string, pet: string, { subscribed, quiet }: { subscribed: boolean; quiet: boolean }, options: Pick<EditOptions, "seen"> = {}): Promise<Household> {
    return this.edit((doc, household) => {
      const h = knownHouse(household, house);
      const current = h.inboxes ?? [];
      const inbox = current.find(i => i.name === name);
      if (!inbox) throw new NotFoundError("Inbox not found");
      const others = inbox.pets.filter(p => p !== pet);
      const pets = subscribed ? (inbox.pets.includes(pet) ? inbox.pets : [...others, pet]) : others;
      const next = { ...inbox, pets, quiet: (inbox.quiet ?? []).filter(p => p !== pet).concat(subscribed && quiet ? [pet] : []) };
      if (subscribed && !inbox.pets.includes(pet)) {
        const channel = h.channels.find(c => c.chat === inbox.channel);
        if (!h.pets.some(p => p.name === pet && roleOf(p) === "bot") || !channel?.pets.includes(pet)) throw new HouseholdError("Place the bot in the inbox's channel first");
      }
      const parsed = configInboxSchema.safeParse(next);
      if (!parsed.success) throw new HouseholdError(parsed.error.issues[0]?.message ?? "Invalid inbox");
      setIn(doc, ["houses", house, "inboxes"], doc.createNode(current.map(i => i.name === name ? parsed.data : i)));
    }, false, options);
  }

  async removeInbox(house: string, name: string, options: EditOptions = {}): Promise<Household> {
    return this.edit((doc, household) => {
      const current = knownHouse(household, house).inboxes ?? [];
      if (!current.some(i => i.name === name)) throw new NotFoundError("Inbox not found");
      setIn(doc, ["houses", house, "inboxes"], doc.createNode(current.filter(i => i.name !== name)));
    }, false, options);
  }

  /**
   * Sets what core reads of a plugin's section (`plugins.<id>.enabled`, `.settings`), in place: the rest of the section,
   * other plugins' and comments stay as written. Settings replace the ones there (checked by the caller against the
   * plugin's manifest); given as a function, they are made from the ones written, read under the same lock as the
   * write (a merge loses no change made meanwhile; what it throws is thrown, nothing written).
   */
  async setPlugin(id: string, { enabled, settings }: { enabled?: boolean; settings?: Record<string, unknown> | ((written: unknown) => Record<string, unknown>) }, options: Pick<EditOptions, "seen"> = {}): Promise<Household> {
    if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(id)) throw new HouseholdError(`${JSON.stringify(id.slice(0, 40))} is not a plugin's id`);
    return this.edit((doc) => {
      if (!isMap(doc.getIn(["plugins"], true))) setIn(doc, ["plugins"], doc.createNode({}));
      unshared(doc, ["plugins", id]);
      if (!isMap(doc.getIn(["plugins", id], true))) setIn(doc, ["plugins", id], doc.createNode({}));
      // The switch changed in place: a comment on its line stays.
      const current = doc.getIn(["plugins", id, "enabled"], true);
      if (enabled !== undefined && isScalar(current)) current.value = enabled;
      else if (enabled !== undefined) setIn(doc, ["plugins", id, "enabled"], doc.createNode(enabled));
      if (settings !== undefined) {
        const path = ["plugins", id, "settings"];
        setPluginSettings(doc, path, typeof settings === "function" ? settings(jsAt(doc, path)) : settings);
      }
      return [["plugins", id]];
    }, false, options);
  }

  async setTimezone(timezone: string): Promise<Household> {
    return this.edit((doc) => { setIn(doc, ["timezone"], doc.createNode(timezone)); });
  }

  /**
   * Sets the features this build has (`HOUSE_FEATURES`, or `names`: a features registry's, the plugins' on among them;
   * any other name is refused) and the preview settings. Each switch given is set in place: the others, a feature this
   * build does not have among them, stay as written, comments too. What another workspace shares by YAML alias is
   * copied to it first (`unshared`): a save changes this workspace only.
   */
  async setHouseFeatures(name: string, settings: { features: Partial<HouseFeatures & Record<KeptSwitch, boolean>> | FeatureSettings["features"]; preview: PreviewSettings }, names?: readonly string[], options: Pick<EditOptions, "seen"> = {}): Promise<Household> {
    const value: FeatureSettings = (names ? featureSettingsSchema(names) : houseFeatureSettingsSchema).parse(settings);
    return this.edit((doc, household) => {
      const house = knownHouse(household, name);
      // Its own first: a switch or map shared by YAML alias with another workspace changes there not at all.
      unshared(doc, ["houses", name, "features"]);
      if (!isMap(doc.getIn(["houses", name, "features"], true))) setIn(doc, ["houses", name, "features"], doc.createNode({}));
      for (const [feature, on] of Object.entries(value.features)) {
        if (on === undefined) continue;
        unshared(doc, ["houses", name, "features", feature]);
        setIn(doc, ["houses", name, "features", feature], doc.createNode(on));
      }
      unshared(doc, ["houses", name, "preview"]);
      setIn(doc, ["houses", name, "preview"], doc.createNode(value.preview));
      // Scouts turned on with no harness chosen for them yet: an enabled bot's harness and key (M6), which the owner
      // changes in Scouts → Settings. Nothing else is written: there is one standard scout.
      if (value.features.scouts && !house.scoutAgent) {
        const pet = house.pets.find(each => each.enabled !== false && each.key);
        if (pet) setIn(doc, ["houses", name, "scoutAgent"], doc.createNode({ agent: pet.agent ?? DEFAULT_HARNESS, key: pet.key, ...(pet.model ? { model: pet.model } : {}) }));
      }
    }, false, options);
  }

  async setWorkspaceResources(name: string, resources: PetResources, options: Pick<EditOptions, "seen"> = {}): Promise<Household> {
    const value = workspaceResourcesSchema.parse(resources);
    return this.edit((doc, household) => {
      knownHouse(household, name);
      setIn(doc, ["houses", name, "resources"], doc.createNode(value));
    }, false, options);
  }

  async setSideworkerProfiles(name: string, profiles: SideworkerProfile[], options: Pick<EditOptions, "seen"> = {}): Promise<Household> {
    const value = sideworkerProfilesSchema.parse(profiles);
    return this.edit((doc, household) => {
      knownHouse(household, name);
      setIn(doc, ["houses", name, "sideworkerProfiles"], doc.createNode(value));
    }, false, options);
  }

  /**
   * Adds a volume (`create`) or replaces one whole; its path is the caller's to have checked on disk (absolute, links
   * resolved). `expected`: the volume as an approval saw it, refused when it changed since; `seen`: its revision as the
   * owner's page or command saw it (`EditOptions.seen`); `accepted`: run once the edit will be written (a new folder
   * made then: `EditOptions.accepted`).
   */
  async putVolume(house: string, name: string, fields: VolumeFields, { create = false, expected, verify, seen, accepted }: { create?: boolean; expected?: Volume | null; verify?: () => void; seen?: EditOptions["seen"]; accepted?: EditOptions["accepted"] } = {}): Promise<Household> {
    const parsedName = volumeNameSchema.safeParse(name);
    if (!parsedName.success) throw new HouseholdError(parsedName.error.issues[0]!.message);
    const parsed = volumeFieldsSchema.safeParse(fields);
    if (!parsed.success) throw new HouseholdError(parsed.error.issues.map(issue => issue.message).join("; "));
    const value = parsed.data;
    const problem = volumePathProblem(value.path);
    if (problem) throw new HouseholdError(problem);
    return this.edit((doc, household) => {
      // The caller's last check, under the config's lock, as part of this write (its bots still the ones asked for).
      verify?.();
      const h = knownHouse(household, house);
      const current = h.volumes?.find(volume => volume.name === name);
      if (expected !== undefined && JSON.stringify(current ?? null) !== JSON.stringify(expected)) throw new HouseholdError(`The volume changed while awaiting approval (or since this command read it): nothing was written`);
      if (create && current) throw new HouseholdError(`volume '${name}' already exists`);
      if (!create && !current) throw new NotFoundError(`unknown volume '${house}/${name}'`);
      const nested = nestingIn(household.houses, house, name, value.path, value.access);
      if (nested) throw new HouseholdError(nested);
      const unknown = value.bots.filter(bot => !h.pets.some(pet => pet.name === bot));
      if (unknown.length) throw new HouseholdError(`unknown bot${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")} in workspace '${house}'`);
      setIn(doc, ["houses", house, "volumes", name], doc.createNode({ path: value.path, access: value.access, bots: value.bots, ...(value.note ? { note: value.note } : {}) }));
    }, false, { seen, ...(accepted ? { accepted } : {}) });
  }

  /** Removes a volume: it is unmounted from its bots' VMs; its folder and files stay as they are. */
  async removeVolume(house: string, name: string, expected?: Volume): Promise<Household> {
    return this.edit((doc, household) => {
      const current = knownHouse(household, house).volumes?.find(volume => volume.name === name);
      if (!current) throw new NotFoundError(`unknown volume '${house}/${name}'`);
      if (expected !== undefined && JSON.stringify(current) !== JSON.stringify(expected)) throw new HouseholdError("The volume changed while awaiting approval");
      doc.deleteIn(["houses", house, "volumes", name]);
      if (!knownHouse(household, house).volumes?.some(volume => volume.name !== name)) doc.deleteIn(["houses", house, "volumes"]);
    });
  }

  /** The agent every scout of the house runs on (a pet's key it may use is checked when the config loads). */
  async setScoutAgent(house: string, agent: ScoutAgent, options: Pick<EditOptions, "seen"> = {}): Promise<Household> {
    const value = scoutAgentSchema.parse(agent);
    return this.edit((doc, household) => {
      knownHouse(household, house);
      setIn(doc, ["houses", house, "scoutAgent"], doc.createNode(value));
    }, false, options);
  }

  async setScoutLimits(house: string, limits: Partial<ScoutLimits>, options: Pick<EditOptions, "seen"> = {}): Promise<Household> {
    const value = scoutLimitsSchema.parse(limits);
    return this.edit((doc, household) => {
      knownHouse(household, house);
      setIn(doc, ["houses", house, "scoutLimits"], doc.createNode(value));
    }, false, options);
  }

  /** `options.beforeWrite`: run under the lock once the edit holds, before it is written (a refusal there writes nothing). */
  async createHouse(name: string, options: EditOptions = {}): Promise<Household> {
    return this.edit((doc, household) => {
      assertCanCreateHouse(household, name);
      for (const check of this.creating) check(name);
      // Nothing beyond what its pets' agents need (the app adds those hosts); the owner extends `allow`. Its features
      // written out, scouts and sideworkers off (`NEW_WORKSPACE_FEATURES`): the owner turns them on.
      setIn(doc, ["houses", name], doc.createNode({ resources: DEFAULT_WORKSPACE_RESOURCES, network: { allow: [] }, features: { ...NEW_WORKSPACE_FEATURES } }));
    }, false, options);
  }

  /** Removes the house with its pets from the config. Their VMs are deleted only when Household removes it (app/deletions.ts records that); after an edit alone they are stopped and kept. */
  async deleteHouse(name: string, options: EditOptions = {}): Promise<Household> {
    return this.edit((doc, household) => {
      knownHouse(household, name);
      doc.deleteIn(["houses", name]);
    }, false, options);
  }

  /** The digest of the config file's text now (`configDigest`; "" text when there is none). */
  /**
   * The config and its `digest`, of one and the same read of the file, under the lock: what a reload goes by and the
   * evidence it records of it (never a later edit's digest beside an earlier edit's config).
   */
  async loadWithDigest(): Promise<{ household: Household; digest: string }> {
    const take = async () => { const { household, text } = await this.read(); return { household, digest: configDigest(text) }; };
    if (!existsSync(dirname(this.path))) return take();
    return withFileLock(this.canonicalPath(), take);
  }

  async digest(): Promise<string> {
    const read = async () => configDigest(existsSync(this.path) ? await Bun.file(this.path).text() : "");
    if (!existsSync(dirname(this.path))) return read();
    return withFileLock(this.canonicalPath(), read);
  }

  /** Adds a key the pets may run on (`keys.<name>`, before the houses); its value is written as given (trimmed). */
  async addKey(name: string, { provider, value, note, houses, allowOverage }: KeyFields, options: EditOptions = {}): Promise<Household> {
    // What the guards hold is let go once the edit's outcome is known: this edit's, or a grouped edit's whole one.
    const releases: (() => void)[] = [];
    const session = this.session;
    try {
      return await this.addKeyEdit(name, { provider, value, note, houses, allowOverage }, options, releases);
    } finally {
      if (session) session.releases.push(...releases);
      else for (const release of releases) { try { release(); } catch { /* let go as far as it can be */ } }
    }
  }

  private async addKeyEdit(name: string, { provider, value, note, houses, allowOverage }: KeyFields, options: EditOptions, releases: (() => void)[]): Promise<Household> {
    return this.edit((doc, household) => {
      assertName("key", name);
      if (household.keys.some((key) => key.name === name)) throw new HouseholdError(`key '${name}' already exists`);
      for (const guard of this.keyGuards) {
        const said = guard(name, options.permit);
        if (typeof said === "string") throw new HouseholdError(said);
        if (said) releases.push(said);
      }
      if (!provider || !value?.trim()) throw new HouseholdError("a key needs a provider and a value");
      keysFirst(doc);
      setIn(doc, ["keys", name], doc.createNode({ provider: providerOf(provider), value: value.trim() }));
      setFields(doc, ["keys", name], { note, houses: housesOf(household, houses), allowOverage: allowOverage || null });
    }, false, options);
  }

  /**
   * Changes a key's provider, value or note (the pets on it run on the new value from their next request). Values are
   * write-only: a blank one keeps the key's, but only for the same provider; another provider takes the value again.
   * Its provider given as it is keeps it, whatever it is (one no harness of this build takes, written by hand).
   */
  async updateKey(name: string, { provider, value, note, houses, allowOverage }: KeyFields, options: EditOptions = {}): Promise<Household> {
    return this.edit((doc, household) => {
      const current = knownKey(household, name);
      const given = value?.trim() || undefined;
      const to = provider === undefined || provider.trim() === current.provider ? undefined : providerOf(provider);
      if (to !== undefined && to !== current.provider && given === undefined) throw new HouseholdError(KEY_MOVED);
      // Off is the default: written only when on.
      setFields(doc, ["keys", name], { provider: to, value: given, note, houses: housesOf(household, houses), allowOverage: allowOverage === undefined ? undefined : allowOverage || null });
    }, false, options);
  }

  /** Adds an owner's secret (`houses.<house>.secrets.<name>`); its pets get its placeholder from their next VM. */
  /**
   * Adds a secret. Its value is typed (`fields.value`), never a credential source's marker (only Household writes one:
   * `TYPED_SOURCE_MARKER`), or comes from a source's account (`from`, checked by the caller against the accounts that
   * source has in this workspace): then the value is that account's marker, and none may be typed.
   */
  async addSecret(houseName: string, name: string, fields: SecretFields, { from, dryRun = false, variableProblem, edit }: { from?: { source: string; account: string }; dryRun?: boolean; variableProblem?: VariableProblem; edit?: EditOptions } = {}): Promise<Household> {
    return this.edit((doc, household) => {
      assertName("secret", name);
      // A variable a harness sets or keeps, said in its own words (naming the harness) before the config's check.
      const clash = fields.env?.trim() ? variableProblem?.(fields.env.trim()) : undefined;
      if (clash) throw new HouseholdError(`${clash}: choose another variable`);
      if ((knownHouse(household, houseName).secrets ?? []).some((secret) => secret.name === name)) throw new HouseholdError(`secret '${name}' already exists`);
      if (from && fields.value !== undefined) throw new HouseholdError("a secret from a credential source takes no value: its source gives it");
      const typed = typedSourceProblem(fields.value);
      if (typed) throw new HouseholdError(typed);
      const value = from ? sourceMarkerOf(from.source, from.account) : fields.value?.trim();
      if (!value || !fields.hosts?.length || !fields.env) throw new HouseholdError("a secret needs a value, at least one host and a variable");
      setIn(doc, ["houses", houseName, "secrets", name], doc.createNode({ value, hosts: fields.hosts.map((host) => host.trim()), env: fields.env.trim() }));
      setFields(doc, ["houses", houseName, "secrets", name], { header: fields.header?.trim().toLowerCase() === DEFAULT_SECRET_HEADER ? null : fields.header, note: fields.note, onlyForCapabilities: fields.hidden ? hiddenList(knownHouse(household, houseName), name) : undefined });
    }, dryRun, edit);
  }

  /**
   * Changes a secret; a new value reaches the gateway at once, a new variable on the pets' next VM. Values are
   * write-only: a blank one keeps the secret's, but only while it goes to the same hosts; a host added takes the
   * value again, unless the owner saw the new destination and kept the value (`keptFor`: an owner card in chat, or
   * `--keep-value` at the command line). Checked and written under one lock, against the config as it is.
   */
  /** `confirmed`: a variable changed on a secret an old scout is tied to (`oldScoutTies`), the owner told what it means. */
  async updateSecret(houseName: string, name: string, fields: SecretFields, { expected, keptFor, variableProblem, confirmed = false }: { expected?: Secret; keptFor?: "owner card" | "command line"; variableProblem?: VariableProblem; confirmed?: boolean } = {}): Promise<Household> {
    return this.edit((doc, household) => {
      const house = knownHouse(household, houseName);
      const current = (house.secrets ?? []).find((secret) => secret.name === name);
      if (expected && JSON.stringify(current) !== JSON.stringify(expected)) throw new HouseholdError("Secret changed while awaiting approval");
      if (!current) throw new NotFoundError(`unknown secret '${name}'`);
      // Its variable is one v0.28 judges within the old scouts' capabilities it is tied to: changed only once confirmed.
      const ties = oldScoutTies(house.legacyScouts, current);
      if (fields.env !== undefined && fields.env.trim() !== current.env && ties.length && !confirmed) throw new OldScoutsConfirm(`${oldScoutSecretWords(houseName, name, ties)} Its variable may then clash there. To change its variable anyway, confirm it (house secret set with --yes).`);
      // Said in its own words only when this edit brings the clash: the saved variable, as it is under this lock, is
      // judged as it always was (a secret grandfathered on one can still be edited and rotated).
      const env = fields.env?.trim();
      const clash = env && env !== current.env ? variableProblem?.(env) : undefined;
      if (clash) throw new HouseholdError(`${clash}: choose another variable`);
      const value = fields.value?.trim() || undefined;
      const typed = typedSourceProblem(value);
      if (typed) throw new HouseholdError(typed);
      if (fields.hosts !== undefined && fields.hosts.length === 0) throw new HouseholdError("a secret needs at least one host");
      // A kept value goes only where it went. A source's marker is no value anyone typed: its source's value goes only to
      // the hosts both the secret and the source name, whatever the secret's hosts become.
      if (value === undefined && keptFor === undefined && !isSourceManaged(current.value) && secretMoves(current.hosts, fields.hosts)) throw new HouseholdError(SECRET_MOVED);
      setFields(doc, ["houses", houseName, "secrets", name], {
        value,
        hosts: fields.hosts?.map((host) => host.trim()),
        env: fields.env?.trim(),
        header: fields.header === undefined ? undefined : fields.header?.trim().toLowerCase() === DEFAULT_SECRET_HEADER ? null : fields.header,
        note: fields.note,
      });
    });
  }

  /** `confirmed`: the owner read that an old scout's capability key names it (`oldScoutSecretWords`), and goes on. */
  async removeSecret(houseName: string, name: string, expected?: Secret, { confirmed = false }: { confirmed?: boolean } = {}): Promise<Household> {
    return this.edit((doc, household) => {
      const house = knownHouse(household, houseName);
      if (expected && JSON.stringify(house.secrets?.find(s => s.name === name)) !== JSON.stringify(expected)) throw new HouseholdError("Secret changed while awaiting approval");
      if (!(house.secrets ?? []).some((secret) => secret.name === name)) throw new NotFoundError(`unknown secret '${name}'`);
      // An earlier release's capability key naming it is inert (scouts v2.2 §1): it keeps no secret from going, but
      // v0.28 would pause the workspace over it, so its owner confirms.
      const users = legacyKeyUsers(house.legacyScouts, name);
      if (users.length && !confirmed) throw new OldScoutsConfirm(`${oldScoutSecretWords(houseName, name, users)} To delete it anyway, confirm it (house secret rm with --yes).`);
      doc.deleteIn(["houses", houseName, "secrets", name]);
    });
  }

  /**
   * "Hide from bots" (amendment 5): hidden, a secret is never a bot's or sideworker's, not even as a placeholder. It
   * reuses the field earlier releases read the same way: hiding writes `onlyForCapabilities` with the old scouts'
   * capabilities whose keys name it (`hiddenList`: none, `[]`, for most), so v0.28 runs those as before; a secret
   * already hidden, by either legacy field, is left byte for byte (a list is never replaced). Showing removes both
   * legacy fields: for one an old scout's key names, only once confirmed (`confirmed`), since v0.28 would pause its
   * workspace over it. No new field, so going back to an earlier release reads it as it was meant.
   */
  async setSecretHidden(houseName: string, name: string, hidden: boolean, { confirmed = false }: { confirmed?: boolean } = {}): Promise<Household> {
    return this.edit((doc, household) => {
      const house = knownHouse(household, houseName);
      const current = (house.secrets ?? []).find((secret) => secret.name === name);
      if (!current) throw new NotFoundError(`unknown secret '${name}'`);
      const path = ["houses", houseName, "secrets", name];
      const marked = doc.hasIn([...path, "onlyForCapabilities"]) || doc.hasIn([...path, "onlyForScouts"]);
      if (hidden && !marked) setIn(doc, [...path, "onlyForCapabilities"], doc.createNode(hiddenList(house, name)));
      if (!hidden && marked) {
        const users = legacyKeyUsers(house.legacyScouts, name);
        if (users.length && !confirmed) throw new OldScoutsConfirm(`${oldScoutSecretWords(houseName, name, users)} To show it to bots anyway, confirm it (house secret bots with --yes).`);
        doc.deleteIn([...path, "onlyForCapabilities"]);
        doc.deleteIn([...path, "onlyForScouts"]);
      }
    });
  }

  /** Removes a key; refused while a pet names it (every pet names its key). `options.beforeWrite`: under the lock, before the file (a removal's pending deletions recorded). */
  async removeKey(name: string, options: EditOptions = {}): Promise<Household> {
    return this.edit((doc, household) => {
      knownKey(household, name);
      const users = household.houses.flatMap((house) => [
        ...(house.scoutAgent?.key === name ? [`${house.name}/scouts`] : []),
        ...house.pets.filter((pet) => pet.key === name).map((pet) => `${house.name}/${pet.name}`),
        ...(house.sideworkerProfiles ?? []).filter(profile => profile.key === name).map(profile => `${house.name}/sideworker-profile:${profile.name}`),
      ]);
      if (users.length > 0) throw new HouseholdError(`key '${name}' is in use by ${users.join(", ")}: give ${users.length > 1 ? "them" : "it"} another key first`);
      doc.deleteIn(["keys", name]);
    }, false, options);
  }

  /**
   * Adds a pet; only the fields given are written. It joins the house's channels `chats` names (each by its id, or the
   * chat of the one channel this build reads there: `findChannel`) in the same edit (each keeps its default: core's
   * `joining`), so the reload that starts it already has it in them; else it is in none.
   */
  async addPet(house: string, pet: string, fields: PetFields = {}, chats: string[] = [], options: Pick<EditOptions, "precondition"> = {}): Promise<Household> {
    return this.edit((doc, household) => {
      assertCanAddPet(household, house, pet);
      // A sideworker's or scout's name while it runs or is being removed: a bot under it would take over its VM's
      // name, home and chat thread.
      if (this.allocations?.(house).some((helper) => helper.name === pet && helper.kind !== "pet")) {
        throw new HouseholdError(`'${pet}' is the name of a sideworker or scout running in workspace '${house}': choose another name, or close it first`);
      }
      setIn(doc, ["houses", house, "pets", pet], doc.createNode({}));
      const { enabled, cpus, memoryMiB, environment, lifecycle, agent, model, reasoningEffort, mode, settings, key, title, emoji, aliases } = petFields(fields);
      setFields(doc, ["houses", house, "pets", pet], { enabled, cpus, memoryMiB, agent, model, reasoningEffort, mode, key, title, emoji, aliases });
      setPetSettings(doc, ["houses", house, "pets", pet], settings);
      setPetLifecycle(doc, ["houses", house, "pets", pet], lifecycle);
      setPetEnvironment(doc, ["houses", house, "pets", pet], environment);
      for (const chat of chats) {
        const { index, channel } = this.findChannel(household, house, chat);
        // One this build cannot read is shown as it is and never changed here, as an edit of it is refused.
        if (channel.unavailable) throw new HouseholdError(`channel ${index + 1} of workspace '${house}' is unavailable (${channel.unavailable.cause === "plugin" ? `plugin ${channel.unavailable.plugin} couldn't read its settings` : "its kind is none this Household has, or its settings are not ones its kind takes"}): a bot can't join it here`);
        setFields(doc, ["houses", house, "channels", index], joining(knownHouse(household, house).channels[index]!, pet));
      }
    }, false, options);
  }

  /** Changes a pet's settings (on reload, another agent recreates its VM; model, reasoning effort or mode restart it). */
  async updatePet(house: string, pet: string, fields: PetFields): Promise<Household> {
    return this.edit((doc, household) => {
      knownPet(household, house, pet);
      const path = ["houses", house, "pets", pet];
      const node = doc.getIn(path, true);
      if (!isMap(node)) {
        // `sibling:` (null) becomes a map; a comment it had goes on top of it.
        const map = doc.createNode({});
        map.commentBefore = isScalar(node) ? node.comment : undefined;
        doc.setIn(path, map);
      }
      const { environment, lifecycle, settings, ...plain } = petFields(fields);
      // Another harness: the settings of the one it had are not its (codex's chatgptApps on claude), so they go.
      const before = knownPet(household, house, pet).pets.find(({ name }) => name === pet)!;
      // Removed (null or ""): the default harness again.
      const next = plain.agent === undefined ? undefined : plain.agent || DEFAULT_HARNESS;
      if (next !== undefined && next !== (before.agent ?? DEFAULT_HARNESS)) doc.deleteIn([...path, "settings"]);
      setFields(doc, path, plain);
      setPetSettings(doc, path, settings);
      setPetEnvironment(doc, path, environment);
      setPetLifecycle(doc, path, lifecycle);
    });
  }

  /** Saves setup only. Applying it is a separate runtime operation; saving never executes shell code. */
  async updatePetEnvironment(house: string, pet: string, fields: PetEnvironmentFields): Promise<Household> {
    return this.updatePet(house, pet, { environment: fields });
  }

  /**
   * Removes a pet from the house and from every channel it is placed in (and as its default). Refused when it is
   * the default of a channel that keeps two pets or more: which one is the default then is the owner's choice.
   */
  async removePet(house: string, pet: string, options: EditOptions = {}): Promise<Household> {
    return this.edit((doc, household) => {
      const verify = removeReferences(doc, knownPet(household, house, pet), pet);
      doc.deleteIn(["houses", house, "pets", pet]);
      verify();
    }, false, options);
  }

  /**
   * Removes every field that names the bot (`BOT_REFERENCE`), whether or not it is in the house's bots any more (one
   * taken out by hand may still be named elsewhere): a bot made later under its name inherits none. Nothing written
   * when nothing names it.
   */
  /** Why the bot could not be taken out of the fields that name it now (checked before a deletion starts), if anything. */
  async referencesProblem(house: string, pet: string): Promise<string | undefined> {
    const found = (await this.load()).houses.find((each) => each.name === house);
    return found ? referencesProblem(found, pet) : undefined;
  }

  async removeReferences(house: string, pet: string): Promise<Household> {
    const named = (found: House) => found.channels.some((channel) => channel.pets.includes(pet) || channel.default === pet)
      || (found.volumes ?? []).some((volume) => volume.bots.includes(pet)) || (found.legacyScouts?.scouts ?? []).some((scout) => scout.routine?.includes(pet))
      || (found.inboxes ?? []).some((inbox) => inbox.pets.includes(pet) || inbox.quiet.includes(pet));
    // A workspace gone from the config names no bot any more: nothing is left to clear.
    const loaded = await this.load();
    const found = loaded.houses.find((each) => each.name === house);
    if (!found || !named(found)) return loaded;
    return this.edit((doc, household) => {
      const now = household.houses.find((each) => each.name === house);
      if (now) removeReferences(doc, now, pet)();
    });
  }

  /**
   * Adds a channel at the end of the house's list (and changes the house's channels `also` names, in the same
   * edit); the config's rules check it (core/channels.ts).
   */
  /** `newOwner`: an owner the channel comes with; `noOwner`: one it must not inherit (removed if there), in the same edit. */
  async addChannel(house: string, { kind, name, pets, default: first, ...own }: ChannelFields & { kind: string }, also: AlsoChannel[] = [], newOwner?: { platform: string; id: string }, noOwner?: { platform: string; id: string }): Promise<Household> {
    return this.edit((doc, household) => {
      if (noOwner) {
        const gone = ownerOf(this.kinds(), noOwner.platform, noOwner.id);
        const path = ["houses", house, "people", "owners", gone.platform];
        if (knownHouse(household, house).people.owners.some(other => sameOwner(other, gone))) {
          ownerList(doc, path);
          removeOwnerItem(doc, path, gone.id);
        }
      }
      if (newOwner) {
        const owner = ownerOf(this.kinds(), newOwner.platform, newOwner.id);
        if (!knownHouse(household, house).people.owners.some(other => sameOwner(other, owner))) {
          const path = ["houses", house, "people", "owners", owner.platform];
          ownerList(doc, path);
          append(doc, path, ownerItem(owner.id));
        }
      }
      const { channels } = knownHouse(household, house);
      for (const other of also) setFields(doc, ["houses", house, "channels", this.alsoIndex(household, house, other)], other.fields);
      append(doc, ["houses", house, "channels"], { kind });
      // Its chat as Telegram has it: a number (YAML's), when it is one.
      const fields = Object.fromEntries(Object.entries(own).map(([key, value]) => [key, key === "chat" && typeof value === "string" ? idValue(value.trim()) : value]));
      setFields(doc, ["houses", house, "channels", channels.length], { name, ...fields, pets, default: first });
    });
  }

  /**
   * Changes the house's channel `address` names (`channelIndex`: its id, or the chat of one this build reads), not its
   * chat, and those `also` names (by chat); the config's rules check the result.
   */
  async updateChannel(house: string, address: string, fields: ChannelFields, also: AlsoChannel[] = []): Promise<Household> {
    return this.edit((doc, household) => {
      setFields(doc, ["houses", house, "channels", this.findChannel(household, house, address).index], fields);
      for (const other of also) setFields(doc, ["houses", house, "channels", this.alsoIndex(household, house, other)], other.fields);
    });
  }

  /**
   * Removes the house's channel `address` names (`channelIndex`: its id, or the chat of one this build reads), resolved
   * under the config's lock; `owner(removed)` names an owner that goes with it in the same edit (an HTTP endpoint's
   * caller, whose trust was given with the endpoint). Resolves to the household written, the channel removed and where
   * it was; `ownerRemoved`: that owner was there and is gone.
   */
  async removeChannel(house: string, address: string, owner?: (removed: ChannelConfig) => { platform: string; id: string } | undefined): Promise<{ household: Household; removed: ChannelConfig; index: number; ownerRemoved?: { platform: string; id: string } }> {
    let removed: ChannelConfig | undefined;
    let ownerRemoved: { platform: string; id: string } | undefined;
    let at = -1;
    const household = await this.edit((doc, read) => {
      const index = (at = this.findChannel(read, house, address).index);
      removed = knownHouse(read, house).channels[index];
      doc.deleteIn(["houses", house, "channels", index]);
      const named = removed && owner?.(removed);
      if (!named) return;
      // Matched against the owners the config holds (each one an id its schema read), never parsed: a channel this build
      // cannot read has as its address only what the file holds there, which nothing may echo or choke on.
      const gone = knownHouse(read, house).people.owners.find((other) => other.platform === named.platform && other.id === named.id.trim());
      if (!gone) return;
      // Kept while a channel this build reads still gives that owner (another endpoint at the same path): its trust stays.
      const still = knownHouse(read, house).channels.some((other, at) => at !== index && !other.unavailable && owner?.(other)?.platform === gone.platform && owner?.(other)?.id.trim() === gone.id);
      if (still) return;
      const path = ["houses", house, "people", "owners", gone.platform];
      ownerList(doc, path);
      removeOwnerItem(doc, path, gone.id);
      ownerRemoved = { platform: gone.platform, id: gone.id };
    });
    return { household, removed: removed!, index: at, ...(ownerRemoved ? { ownerRemoved } : {}) };
  }

  /**
   * Adds an owner of the house on a platform, by the id it knows them by (to `owners.<platform>`); one it has
   * already keeps its place, and a note given becomes its note. Whether the id is one of the platform's is the app's check.
   */
  async addOwner(house: string, platform: string, id: string, note?: string | null): Promise<Household> {
    const owner = ownerOf(this.kinds(), platform, id);
    return this.edit((doc, household) => {
      const path = ["houses", house, "people", "owners", owner.platform];
      if (knownHouse(household, house).people.owners.some((other) => sameOwner(other, owner))) {
        if (note?.trim()) setOwnerNote(doc, path, owner, note, house);
        return;
      }
      ownerList(doc, path);
      append(doc, path, ownerItem(owner.id, note));
    });
  }

  /**
   * Sets or (null, "") removes the note of an owner of the house: one written `{id, note}` keeps its other keys'
   * comments; a bare id becomes `{id, note}` only when a note is set.
   */
  async updateOwner(house: string, platform: string, id: string, note: string | null): Promise<Household> {
    const owner = ownerOf(this.kinds(), platform, id);
    return this.edit((doc, household) => {
      knownHouse(household, house);
      setOwnerNote(doc, ["houses", house, "people", "owners", owner.platform], owner, note, house);
    });
  }

  /**
   * Removes an owner of the house on a platform (its id read as the schema reads it); one it lacks: nothing. One on a
   * platform this build does not have, as the config holds it, can be removed too (never added or edited).
   */
  async removeOwner(house: string, platform: string, id: string): Promise<Household> {
    return this.edit((doc, household) => {
      const held = knownHouse(household, house).people.owners.find((each) => each.platform === platform.trim() && each.id === id.trim());
      const owner = held && !kindPlatforms(this.kinds()).includes(held.platform) ? held : ownerOf(this.kinds(), platform, id);
      const path = ["houses", house, "people", "owners", owner.platform];
      ownerList(doc, path);
      removeOwnerItem(doc, path, owner.id);
    });
  }

  /**
   * Adds an allowlist entry (`host`, `host:port`, a wildcard) at the end of the house's allowlist, written as
   * `entry` says it (the one spelling the CLI and the web UI echo); one it has stays as it is (`changed` false).
   * A grant of the same endpoint (`grantHost`) becomes the owner's own entry: it may then reach a private address.
   */
  async allowHost(house: string, host: string): Promise<AllowlistEdit> {
    const { text, endpoint } = allowEntry(host);
    let changed = false;
    const household = await this.edit((doc, household) => {
      if (ownEntries(knownHouse(household, house)).some((entry) => sameEndpoint(entry, endpoint))) return;
      changed = true;
      dropEndpoint(doc, networkList(house, "granted"), endpoint);
      appendItem(doc, networkList(house, "allow"), text);
    });
    return { household, entry: text, changed };
  }

  /** Adds a previewed set in one locked write; invalid entries leave the entire set unchanged. */
  async allowHosts(house: string, hosts: readonly string[]): Promise<{ household: Household; added: string[] }> {
    const entries = hosts.map(allowEntry); // validate the entire batch before editing
    const added: string[] = [];
    const household = await this.edit((doc, household) => {
      const existing = ownEntries(knownHouse(household, house));
      for (const { text, endpoint } of entries) {
        if (existing.some((entry) => sameEndpoint(entry, endpoint))) continue;
        dropEndpoint(doc, networkList(house, "granted"), endpoint);
        appendItem(doc, networkList(house, "allow"), text);
        existing.push(endpoint);
        added.push(text);
      }
    });
    return { household, added };
  }

  /**
   * Records what the owner approved for good from a pet's request in chat, under the house's `network.granted`:
   * unlike `allow`, which the owner writes on purpose, it reaches public addresses only, wherever its name leads
   * later. One exact `host` or `host:port`; an endpoint the house already lists stays as it is.
   */
  async grantHost(house: string, host: string): Promise<AllowlistEdit> {
    const endpoint = parseEndpoint(host.trim());
    if (!endpoint) throw new HouseholdError(`'${host}' is not host or host:port: a grant names one exact host`);
    const text = formatAllowEntry(endpoint);
    let changed = false;
    const household = await this.edit((doc, household) => {
      if (knownHouse(household, house).network.allow.some((entry) => sameEndpoint(entry, endpoint))) return;
      changed = true;
      appendItem(doc, networkList(house, "granted"), text);
    });
    return { household, entry: text, changed };
  }

  /** Removes the entry from the house's allowlist and its grants (the other entries keep their comments); one it lacks: `changed` false. */
  async disallowHost(house: string, host: string): Promise<AllowlistEdit> {
    const { text, endpoint } = allowEntry(host);
    let changed = false;
    const household = await this.edit((doc, household) => {
      knownHouse(household, house);
      for (const list of ["allow", "granted"] as const) if (dropEndpoint(doc, networkList(house, list), endpoint)) changed = true;
    });
    return { household, entry: text, changed };
  }

  /**
   * The keys household.yaml has now, read under its lock from a read that can tell a key is gone (p6-design.md §4.11):
   * the file there, a file (a link to one is followed, as for every read), read whole and not blank. Throws
   * `Indeterminate` otherwise (missing, blank, a folder, unreadable, a link whose target can't be reached): what decides
   * that a removed key's sign-in may be deleted must never take such a read for "no keys". A setup's empty household is
   * `load`'s, never this.
   */
  async conclusiveKeys(): Promise<AgentKey[]> {
    if (this.session) return this.session.household.keys;
    return withFileLock(this.canonicalPath(), async () => {
      let text: string;
      try {
        if (!(await stat(this.path)).isFile()) throw new Indeterminate(this.path, "it is not a file");
        text = await readFile(this.path, "utf8");
      } catch (error) {
        if (error instanceof Indeterminate) throw error;
        throw new Indeterminate(this.path, (error as NodeJS.ErrnoException).code ?? "it can't be read");
      }
      if (!text.trim()) throw new Indeterminate(this.path, "it is blank");
      const { doc, household } = await this.parsed(text);
      // Comments only, or a bare `---`: no settings at all, as blank is (a mapping with no keys left is a real answer).
      if (!isMap(doc.contents)) throw new Indeterminate(this.path, "it holds no settings");
      return household.keys;
    });
  }

  private async read(): Promise<{ doc: Document; household: Household; text: string }> {
    const file = Bun.file(this.path);
    return this.parsed((await file.exists()) ? await file.text() : "");
  }

  private async parsed(text: string): Promise<{ doc: Document; household: Household; text: string }> {
    const doc = parseDocument(text);
    // Its first line only: the rest quotes the file, and the file holds tokens and keys.
    if (doc.errors.length > 0) throw new OwnerError(`invalid YAML in ${this.path}: ${doc.errors[0]!.message.split("\n")[0]}${wildcardHint(doc.errors[0]!.message)}`);
    const version = configVersionOf(doc);
    if (version > CONFIG_VERSION) throw new OwnerError(`${this.path} is from a newer Household (config version ${version}, this one knows up to ${CONFIG_VERSION}): update Household, or restore the backup taken before it migrated (house migrate backups)`);
    return { doc, household: this.noted(parseHousehold(plainOf(doc, this.path), this.path, this.kinds(), this.schemas), text, await this.writeCount()), text };
  }

  /** The config's version: the last config migration it has had (0: none yet, or no config at all). */
  async version(): Promise<number> {
    if (!existsSync(this.path)) return CONFIG_VERSION; // nothing to migrate: a new one is written at the latest
    return configVersionOf((await withFileLock(this.canonicalPath(), () => this.read())).doc);
  }

  /**
   * Runs one config migration and records it as the config's version, unless the config has had it: the document as
   * it rewrites it must still be a valid config. Resolves to whether it ran, and if so whether it changed anything
   * but the version (a config written without a version by hand, say, already as the latest makes it).
   */
  async applyMigration(migration: ConfigMigration): Promise<false | "changed" | "unchanged"> {
    if (!existsSync(this.path)) return false;
    return this.admitted((ticket) => withFileLock(this.canonicalPath(), async () => {
      const { doc } = await this.read();
      if (configVersionOf(doc) >= migration.id) return false;
      // A document with no settings (blank, comments only, a bare `---`) is left as it is: stamped, it would read as a
      // config with nothing in it (no keys: a removal's recovery would take a live sign-in for gone). Its first edit
      // writes it at the latest version, as a new one is.
      if (!isMap(doc.contents)) return false;
      // Its version its own first, as it reads now: no migration moves or removes what it names, nor it what they read.
      ownVersion(doc);
      const before = doc.toString();
      migration.change(doc);
      const changed = doc.toString() !== before;
      setConfigVersion(doc, migration.id);
      parseHousehold(doc.toJS(), this.path, this.kinds(), this.schemas);
      ticket?.publish();
      await this.countWrite();
      const unsynced = await writeWhole(this.path, doc.toString());
      if (unsynced) throw notSynced(this.path, unsynced);
      return changed ? "changed" : "unchanged";
    }));
  }

  /** Runs the config migrations it has not had, in order (the daemon runs them with the state's: app/migrations.ts). */
  async migrate(): Promise<ConfigMigration[]> {
    const ran: ConfigMigration[] = [];
    for (const migration of CONFIG_MIGRATIONS) if (await this.applyMigration(migration)) ran.push(migration);
    return ran;
  }

  /**
   * Why `after` takes a workspace past its CPU/RAM budget, for one whose budget or bots' sizes the edit changes: by the
   * daemon's rule (what it would pause), and by that rule with the sideworkers and scouts running now added (so what a
   * save accepts never pauses, and never takes what running helpers hold).
   */
  private overBudget(before: Household, after: Household): string | undefined {
    for (const house of after.houses) {
      // The daemon's rule (`budgetExcess`, from the config alone): what it would pause, this refuses. Only for a workspace
      // whose budget or bots' sizes this edit changes: another one past it already (typed in by hand) holds up no edit
      // elsewhere, and can be fixed here.
      const previous = before.houses.find(h => h.name === house.name);
      if (previous && JSON.stringify(budgetInputs(previous)) === JSON.stringify(budgetInputs(house))) continue;
      const [problem] = budgetProblems(house);
      if (problem) return `Workspace '${house.name}': ${problem}.`;
      const [live] = liveBudgetExcess(house, this.allocations?.(house.name) ?? []);
      if (live) return `Workspace '${house.name}': its enabled bots and the sideworkers and scouts running now would take ${live.resource === "cpus" ? `${live.taken} vCPU, more than its budget of ${live.total} vCPU` : `${gib(live.taken)} of RAM, more than its budget of ${gib(live.total)}`}: close a sideworker or scout, or make the change smaller.`;
    }
    return undefined;
  }

  /** `dryRun`: the edit is made and checked as any other, then not written (whether it would hold, said before it is asked for). */
  /**
   * `change` may return the paths it wrote: a schema failure after it (the config was valid as read, under the same
   * lock) is then the edit's own (`ConfigInvalid` stage "edit"), and names them.
   */
  private async edit(change: (doc: Document, household: Household) => void | PropertyKey[][], dryRun = false, options: EditOptions = {}): Promise<Household> {
    if (this.session) return this.step(this.session, change, dryRun, options);
    return this.admitted(async (ticket) => {
      await this.prepare?.();
      await mkdir(dirname(this.path), { recursive: true });
      const fresh = !existsSync(this.path);
      return withFileLock(this.canonicalPath(), async () => {
        const { doc, household } = await this.read();
        if (doc.hasIn(["secrets"])) throw new HouseholdError("Legacy secrets need migration before editing: run house migrate apply, or start Household to migrate with a backup");
        const refused = await options.precondition?.(household);
        if (refused) throw new HouseholdError(refused);
        this.assertSeen(household, options.seen);
        // A new config (or one with no settings yet) is written at the latest: nothing to migrate.
        if (fresh || !isMap(doc.contents)) setConfigVersion(doc, CONFIG_VERSION);
        const written = this.changed(doc, household, change);
        if (dryRun) return written;
        if (options.accepted) await options.accepted();
        const previousText = existsSync(this.path) ? await Bun.file(this.path).text() : undefined;
        // Earlier releases' scout sections the edit left alone keep their text byte for byte (going back to v0.28).
        const text = keepLegacyText(previousText, doc.toString());
        options.beforeWrite?.({ before: configDigest(previousText ?? ""), after: configDigest(text) });
        ticket?.publish();
        const count = await this.countWrite();
        const unsynced = await writeWhole(this.path, text, options.publishing);
        this.noted(written, text, count);
        // Written for good (no rollback after this): the caller may record that it was.
        options.afterWrite?.();
        for (const listener of this.written) { try { listener(written); } catch { /* derived state; the next write or reload redoes it */ } }
        if (unsynced) throw notSynced(this.path, unsynced);
        return written;
      });
    });
  }

  /**
   * `change` made to `doc` (the config `household` was read as) and checked as every edit is: the household it makes,
   * or refused (thrown), `doc` changed either way.
   */
  private changed(doc: Document, household: Household, change: (doc: Document, household: Household) => void | PropertyKey[][]): Household {
    const before = new Set(this.check(household));
    // What already keeps a workspace from applying (typed in by hand: the daemon pauses it) holds up no edit, and can be fixed here.
    const problemsBefore = workspaceProblems(household.houses, this.kinds(), this.bots);
    const unknownBefore = unknownKinds(household);
    // Most edits return nothing of the kind (a one-line arrow may return whatever its call does).
    const returned: unknown = change(doc, household), touched = Array.isArray(returned) ? returned as PropertyKey[][] : [];
    let written: Household;
    try { written = parseHousehold(doc.toJS(), this.path, this.kinds(), this.schemas); } // an edit that breaks the config is not written
    catch (error) {
      if (error instanceof ConfigInvalid) throw new ConfigInvalid(error.source, error.issues, error.list, "edit", touched);
      throw error;
    }
    // Nor one that writes a channel of a kind this build does not know, or adds what keeps a workspace from applying.
    const [unknown] = more(unknownBefore, unknownKinds(written));
    if (unknown) {
      const issue = unknownKindIssue(this.kinds(), ["houses", unknown.house, "channels", unknown.index]);
      throw new ConfigInvalid(this.path, issuesText([issue]), [issue], "edit", touched);
    }
    const problems = more(problemsBefore, workspaceProblems(written.houses, this.kinds(), this.bots));
    if (problems.length > 0) throw problemsInvalid(this.path, problems, touched);
    if (configVersionOf(doc) < 4 && written.houses.some(house => house.secrets?.length)) throw new HouseholdError("Workspace secrets need config migration first: run house migrate apply, or start Household to migrate with a backup");
    const problem = this.overBudget(household, written);
    if (problem) throw new HouseholdError(problem);
    const added = this.check(written).filter((problem) => !before.has(problem));
    if (added.length > 0) throw new HouseholdError(added.join("\n"));
    return written;
  }

  /** One step of an `inOneEdit`: made on a copy of its document, kept only once it passed every check (nothing written yet). */
  private async step(session: Session, change: (doc: Document, household: Household) => void | PropertyKey[][], dryRun: boolean, options: EditOptions): Promise<Household> {
    const refused = await options.precondition?.(session.household);
    if (refused) throw new HouseholdError(refused);
    this.assertSeen(session.household, options.seen);
    const doc = session.doc.clone();
    const written = this.changed(doc, session.household, change);
    if (dryRun) return written;
    session.doc = doc;
    session.household = this.noted(written, doc.toString(), session.count);
    if (options.beforeWrite) session.before.push(options.beforeWrite);
    if (options.accepted) session.accepted.push(options.accepted);
    if (options.publishing) session.publishing.push(options.publishing);
    if (options.afterWrite) session.after.push(options.afterWrite);
    return written;
  }

  /**
   * Several changes as one edit of the file: `work` is handed a store whose edits (and reads: `load`) are of one document,
   * under the config's lock taken once, each checked as any edit is; written once when `work` resolves (nothing, when it
   * throws or changed nothing). Admitted by the gate before anything runs, for the whole of it.
   */
  async inOneEdit<T>(work: (tx: ConfigStore) => Promise<T>): Promise<T> {
    if (this.session) return work(this);
    return this.admitted(async (ticket) => {
      await this.prepare?.();
      await mkdir(dirname(this.path), { recursive: true });
      const fresh = !existsSync(this.path);
      return withFileLock(this.canonicalPath(), async () => {
        const { doc, household, text: previousText } = await this.read();
        if (doc.hasIn(["secrets"])) throw new HouseholdError("Legacy secrets need migration before editing: run house migrate apply, or start Household to migrate with a backup");
        if (fresh || !isMap(doc.contents)) setConfigVersion(doc, CONFIG_VERSION);
        const start = doc.toString();
        const session: Session = { doc, household, count: await this.writeCount(), before: [], accepted: [], publishing: [], after: [], releases: [] };
        const tx = Object.create(this) as ConfigStore;
        tx.session = session;
        try { return await this.sessionWork(session, tx, work, start, fresh, previousText, ticket); }
        finally { for (const release of session.releases) { try { release(); } catch { /* let go as far as it can be */ } } }
      });
    });
  }

  private async sessionWork<T>(session: Session, tx: ConfigStore, work: (tx: ConfigStore) => Promise<T>, start: string, fresh: boolean, previousText: string, ticket: WriteTicket | undefined): Promise<T> {
    const value = await work(tx);
    if (session.doc.toString() === start && !fresh) return value;
    for (const accepted of session.accepted) await accepted();
    const text = keepLegacyText(previousText, session.doc.toString());
    for (const before of session.before) before({ before: configDigest(previousText), after: configDigest(text) });
    ticket?.publish();
    const count = await this.countWrite();
    const unsynced = await writeWhole(this.path, text, () => { for (const publishing of session.publishing) publishing(); });
    this.noted(session.household, text, count);
    for (const after of session.after) after();
    for (const listener of this.written) { try { listener(session.household); } catch { /* derived state */ } }
    if (unsynced) throw notSynced(this.path, unsynced);
    return value;
  }

  /** The config's revision now (its write count, then its text's digest), read without its lock: what a caller compares later. */
  async revisionNow(): Promise<{ count: number; digest: string }> {
    const count = await this.writeCount();
    const text = existsSync(this.path) ? await Bun.file(this.path).text() : "";
    return { count, digest: configDigest(text) };
  }
}

/**
 * What `after` has more of than `before`, by key: one more of a problem there already (a third copy of a channel
 * written twice) is more, though its key is not new.
 */
function more<T extends { key: string }>(before: readonly T[], after: readonly T[]): T[] {
  const left = new Map<string, number>();
  for (const { key } of before) left.set(key, (left.get(key) ?? 0) + 1);
  return after.filter(({ key }) => {
    const count = left.get(key) ?? 0;
    left.set(key, count - 1);
    return count <= 0;
  });
}

/**
 * The channels of a kind this build does not know, each by its house and key (never its place in the list): an edit
 * that writes one more is refused (one there already, its messenger removed, stays as it is).
 */
function unknownKinds(household: Household): { house: string; index: number; key: string }[] {
  return household.houses.flatMap((house) => house.channels.flatMap((channel, index) => channel.unavailable?.cause === "kind" ? [{ house: house.name, index, key: `${house.name}\0${channelKey(channel)}` }] : []));
}

function knownHouse(household: Household, name: string): House {
  const house = findHouse(household, name);
  if (!house) throw new NotFoundError(`unknown workspace '${name}'`);
  return house;
}

/**
 * Writes the file whole: a temp file next to the real one (a symlinked config stays a symlink), mode 600 always
 * (it holds the keys and bot tokens), synced to disk, renamed over it, so a reader sees the old file or the new one,
 * never half of it, and a crash never leaves an empty or partial file under its name (H11; on macOS a plain fsync,
 * not F_FULLFSYNC: a power cut can still lose it from the drive's cache); the folder is synced after, so the rename is
 * on disk too (a failure there resolves to its code). `beforeRename`: called once the temp file is written, right before the rename
 * that can publish it (a failure before it left the file as it was).
 */
async function writeWhole(path: string, text: string, beforeRename?: () => void): Promise<string | undefined> {
  const real = await realpath(path).catch(() => path);
  const temp = join(dirname(real), `.${basename(real)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(text, "utf8");
      await handle.chmod(0o600); // past the umask
      await handle.sync();
    } finally {
      await handle.close();
    }
    beforeRename?.();
    await rename(temp, real);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  return syncFolderAfter(dirname(real));
}

/** What a file system answers when it cannot sync a folder at all: taken as nothing to do. */
const SYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP"]);

/**
 * Syncs `folder` after a rename in it published a write. The write is published already, so nothing is thrown here:
 * resolves to the error code of a sync that failed (M11: its caller finishes the change, then says so), none when it
 * was synced or the file system can't sync a folder at all.
 */
async function syncFolderAfter(folder: string): Promise<string | undefined> {
  let handle;
  try { handle = await open(folder, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0)); } catch (error) { return (error as NodeJS.ErrnoException).code ?? "error"; }
  try { await handle.sync(); return undefined; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "error";
    return SYNC_UNSUPPORTED.has(code) ? undefined : code;
  } finally { await handle.close(); }
}

/** A write published whose folder could not be synced (M11): said once the change is done, never taken as not made. */
const notSynced = (path: string, code: string) => new HouseholdError(`${path} was saved, but its folder could not be synced to disk (${code}): the change is in place, but a power cut could still undo it; check the disk`);

/**
 * A pet's fields as written: a title or emoji of only spaces, or no aliases, is none (the key goes); an emoji fully
 * qualified (❤ → ❤️; one that is not an emoji is written as given, and the schema says what is wrong).
 */
function petFields(fields: PetFields): PetFields {
  const cleared = (text: string | null | undefined) => (typeof text === "string" ? text.trim() || null : text);
  const emoji = cleared(fields.emoji);
  return {
    ...fields,
    ...("title" in fields ? { title: cleared(fields.title) } : {}),
    ...("emoji" in fields ? { emoji: emoji ? (emojiOf(emoji) ?? emoji) : emoji } : {}),
    ...(fields.aliases?.length === 0 ? { aliases: null } : {}),
  };
}

/**
 * A pet's agent settings as written (`settings:`): null removes the map; else each key given is set, or removed
 * for null or ""; a map left empty goes. Which keys and values are right the agents say (the config check).
 */
function setPetSettings(doc: Document, path: (string | number)[], settings: PetFields["settings"]): void {
  if (settings === undefined) return;
  if (settings === null) return void doc.deleteIn([...path, "settings"]);
  if (!isMap(doc.getIn([...path, "settings"], true))) doc.setIn([...path, "settings"], doc.createNode({}));
  setFields(doc, [...path, "settings"], settings);
  const node = doc.getIn([...path, "settings"], true);
  if (isMap(node) && node.items.length === 0) doc.deleteIn([...path, "settings"]);
}

/** A provider key's houses as written: each one known; null (every house) for none. */
function housesOf(household: Household, houses: string[] | null | undefined): string[] | null | undefined {
  if (houses === undefined || houses === null) return houses;
  const names = [...new Set(houses.map((house) => house.trim()).filter(Boolean))];
  for (const house of names) knownHouse(household, house);
  return names.length > 0 ? names : null;
}

function knownKey(household: Household, name: string): AgentKey {
  const key = household.keys.find((each) => each.name === name);
  if (!key) throw new NotFoundError(`unknown key '${name}'`);
  return key;
}

function providerOf(text: string): Provider {
  const known = PROVIDERS.find((each) => each === text.trim());
  if (!known) throw new HouseholdError(`unknown provider '${text}' (known: ${PROVIDERS.join(", ")})`);
  return known;
}

/** A config without `keys:` gets it on top, so the keys come before the houses that use them. */
function keysFirst(doc: Document): void {
  if (doc.contents === null) doc.contents = doc.createNode({}) as never;
  const top = doc.contents;
  if (!isMap(top) || top.has("keys")) return;
  const key = new Scalar("keys");
  // A comment on top of the file stays on top.
  const first = top.items[0]?.key;
  if (isScalar(first) && first.commentBefore) [key.commentBefore, first.commentBefore] = [first.commentBefore, undefined];
  top.items.unshift(new Pair(key, doc.createNode({})));
}

/**
 * Takes the bot out of every field of its house that names it: channels (and as their default: refused when that
 * channel keeps two bots or more, whose default is the owner's choice), folders, scouts' routine lists, inbox
 * subscriptions (refused when it alone gets an inbox's events silently).
 */
/** Why the bot cannot be taken out of the fields that name it (an inbox it alone gets silently), if anything. */
function referencesProblem(found: House, pet: string): string | undefined {
  const silent = (found.inboxes ?? []).find((inbox) => inbox.delivery === "silent" && inbox.pets.length === 1 && inbox.pets[0] === pet);
  return silent ? `${pet} is the only bot of inbox ${silent.name}, which delivers silently: subscribe another bot, have it announce, or remove the inbox, first` : undefined;
}

/**
 * Every workspace's legacy sections (`capabilities`, `scouts`) as read now, aliases resolved: what a bot's deletion
 * compares before any of its edits and after all of them. Unreadable (an alias left without its anchor): undefined.
 */
function legacySections(doc: Document): Record<string, unknown> | undefined {
  try {
    const houses = doc.getIn(["houses"], true);
    if (!isMap(houses)) return {};
    const all = houses.toJS(doc) as Record<string, Record<string, unknown> | null>;
    return Object.fromEntries(Object.entries(all ?? {}).map(([name, house]) => [name, { capabilities: house?.capabilities ?? null, scouts: house?.scouts ?? null }]));
  } catch { return undefined; }
}

/**
 * Takes the bot out of every field that names it (channels, volumes, old scouts' routine lists, inboxes). Returns the
 * check to run once the whole edit is made (the bot's own entry deleted too): every workspace's legacy sections, as
 * read, must be what they were before any of it but for that bot gone from those routine lists; else it is refused,
 * nothing written.
 */
function removeReferences(doc: Document, found: House, pet: string): () => void {
  const house = found.name;
  // Before any edit of this deletion: what nothing but the routine lists it names may change, in any workspace.
  const baseline = legacySections(doc);
  found.channels.forEach((channel, index) => {
    if (!channel.pets.includes(pet) && channel.default !== pet) return;
    const path = ["houses", house, "channels", index];
    if (channel.default === pet) {
      if (channel.pets.length > 2) {
        throw new HouseholdError(`${pet} is the default of channel ${channel.name ?? channel.kind} (chat ${channel.chat}), which has other bots: make another one its default first`);
      }
      doc.deleteIn([...path, "default"]);
    }
    removeItems(doc, [...path, "pets"], (item) => item === pet);
  });
  // Its volumes stay for their other bots (or none): the folders are the owner's, not the bot's.
  for (const volume of found.volumes ?? []) if (volume.bots.includes(pet)) removeItems(doc, ["houses", house, "volumes", volume.name, "bots"], (item) => item === pet);
  // An earlier release's routine list naming it (inert now) loses it too: going back, a bot made later under its name
  // starts strict there. The one narrowing edit Household makes to the legacy sections.
  // A list shared through YAML anchors (the list itself an alias or anchored, or an anchored entry in it) is refused:
  // narrowing it would change what else uses it. Then the legacy sections as read must be what they were but for the
  // bot gone from routine lists: nothing else of any old scout or capability changed.
  const legacy = ["houses", house];
  const touched = (found.legacyScouts?.scouts ?? []).flatMap((scout, index) => (scout.routine?.includes(pet) ? [{ scout, index }] : []));
  for (const { scout, index } of touched) {
    const routine = doc.getIn([...legacy, "scouts", index, "routine"], true);
    const shared = isAlias(routine) || !isSeq(routine) || !!routine.anchor || routine.items.some((item) => isNode(item) && !!item.anchor);
    if (shared) throw new HouseholdError(`old scout ${scout.name}'s routine list is shared with other entries of household.yaml (a YAML anchor or alias): Household won't take ${pet} off it for you; nothing was changed. Take ${pet} off that list by hand (or give the scout a list of its own), then delete the bot`);
  }
  for (const { index } of touched) removeItems(doc, [...legacy, "scouts", index, "routine"], (item) => item === pet);
  // Through JSON: what anchors share is read as one object, and only the edited workspace's copy may change.
  const expected = baseline === undefined ? undefined : JSON.parse(JSON.stringify(baseline)) as Record<string, { scouts: ({ routine?: unknown[] } & Record<string, unknown>)[] | null }>;
  for (const { index } of touched) { const entry = expected?.[house]?.scouts?.[index]; if (entry && Array.isArray(entry.routine)) entry.routine = entry.routine.filter((name) => name !== pet); }
  // Its inbox subscriptions too: a bot made later under its name is subscribed to none. An inbox that delivers silently
  // to it alone would be left with no one: the owner decides first.
  const problem = referencesProblem(found, pet);
  if (problem) throw new HouseholdError(problem);
  (found.inboxes ?? []).forEach((inbox, index) => {
    if (!inbox.pets.includes(pet) && !inbox.quiet.includes(pet)) return;
    removeItems(doc, ["houses", house, "inboxes", index, "quiet"], (item) => item === pet);
    removeItems(doc, ["houses", house, "inboxes", index, "pets"], (item) => item === pet);
  });
  return () => {
    const after = legacySections(doc);
    if (baseline !== undefined && (after === undefined || JSON.stringify(after) !== JSON.stringify(expected))) throw new HouseholdError(`deleting ${pet} would change more of the old scouts and capabilities than ${touched.length ? "its routine lists" : "nothing"} (they share YAML anchors with what it changes): nothing was changed; untangle them by hand, then delete the bot`);
  };
}

function knownPet(household: Household, house: string, pet: string): House {
  const found = knownHouse(household, house);
  if (!found.pets.some(({ name }) => name === pet)) throw new NotFoundError(`workspace '${house}' has no bot '${pet}'`);
  return found;
}

/**
 * `value` as JSON would write it (the same text for the same content; what it leaves out it leaves out), with a value
 * inside itself (a YAML alias inside what it names: `&a [*a]`) written as how many levels up it loops, never followed,
 * in a form no JSON text has (between raw NULs), so no literal value is ever read the same as a loop.
 */
function digestInput(value: unknown, within: readonly object[] = []): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  const loop = within.indexOf(value);
  // Outside any JSON text (a raw NUL never appears in JSON, where a string writes it escaped): no literal reads as it.
  if (loop >= 0) return `\u0000loop ${within.length - loop}\u0000`;
  const inside = [...within, value];
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined || typeof item === "function" || typeof item === "symbol" ? "null" : digestInput(item, inside))).join(",")}]`;
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") return JSON.stringify(value) ?? "null";
  const fields = Object.entries(value).filter(([, item]) => item !== undefined && typeof item !== "function" && typeof item !== "symbol");
  return `{${fields.map(([key, item]) => `${JSON.stringify(key)}:${digestInput(item, inside)}`).join(",")}}`;
}

/**
 * Channel ids keyed by `key` (a store's own, random: none outlives it). A channel's id is its place in its house's list
 * and an HMAC of the house, that place and the revision of the config it was read from (`ConfigStore.revisionOf`):
 * never anything the channel holds. So an id names the channel at that place of that very config: after any write
 * (this store's, or one by hand: the file then reads otherwise) every id given before is stale and refused, whatever
 * is at its place now (the same fields removed and added again included). Keyed, it tells nothing of a channel; no
 * chat of a kind this build reads looks like one.
 */
function channelIds(key: Uint8Array) {
  const ref = (revision: string, house: string, index: number) =>
    `${index}.${createHmac("sha256", key).update(JSON.stringify([house, index, revision])).digest("hex").slice(0, 16)}`;
  /**
   * The house's channel `address` names in `household` (of `revision`), and where: by its id, any one of them (a stale
   * id is refused); by its chat (what forms and the CLI have always given), only one this build reads (never one of a
   * kind it does not know, or whose fields it refused: its chat is only what the file holds there), and only when
   * exactly one has that chat.
   */
  const find = (household: Household, revision: string, house: string, address: string) => {
    const { channels } = knownHouse(household, house);
    const given = address.trim();
    if (/^\d+\.[0-9a-f]{16}$/.test(given)) {
      const index = Number(given.split(".")[0]);
      const channel = channels[index];
      if (channel && ref(revision, house, index) === given) return { index, channel };
      // Ids are this run's and this revision's: one from before a restart is refused as one from before a write is.
      throw new StaleChannel("the page is out of date (Household restarted, or its config changed since): look again");
    }
    const readable = channels.flatMap((channel, index) => (channel.unavailable ? [] : [{ index, channel }]));
    const found = readable.filter(({ channel }) => channel.chat === given);
    if (found.length > 1) throw new HouseholdError(`workspace '${house}' has ${found.length} channels of chat '${given}': name the one you mean by its id`);
    if (!found[0]) throw new NotFoundError(`workspace '${house}' has no channel of chat '${address}' (its chats: ${readable.map(({ channel }) => channel.chat).join(", ") || "none"})`);
    return found[0];
  };
  return { ref, find };
}

/**
 * What hiding secret `name` writes into `onlyForCapabilities`: the old scouts' capabilities whose keys name it, so
 * v0.28 still runs them (it pauses a workspace whose capability key names a secret not restricted to it); for any
 * other secret none (`[]`). Either way hidden from bots here.
 */
const hiddenList = (house: House, name: string): string[] => legacyKeyUsers(house.legacyScouts, name);

/**
 * Sets the given fields of the map at `path` (its other keys and comments kept); null or "" removes one. A list
 * that keeps the order of the one there (some items gone, new ones at the end) is changed item by item, so the
 * items that stay keep their comments and style.
 */
function setFields(doc: Document, path: (string | number)[], fields: object): void {
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (value === null || value === "") {
      doc.deleteIn([...path, key]);
      continue;
    }
    const node = doc.getIn([...path, key], true);
    if (Array.isArray(value) && isSeq(node)) {
      const kept = node.items.filter((item) => value.includes(isScalar(item) ? item.value : item));
      const keptValues = kept.map((item) => (isScalar(item) ? item.value : item));
      const added = value.filter((item) => !keptValues.includes(item));
      if (JSON.stringify([...keptValues, ...added]) === JSON.stringify(value)) {
        node.items = [...kept, ...added.map((item) => doc.createNode(item))];
        continue;
      }
    }
    doc.setIn([...path, key], doc.createNode(typeof value === "string" ? value.trim() : value));
  }
}

/** The plain value at `path` as the file reads (aliases resolved), or undefined. */
function jsAt(doc: Document, path: string[]): unknown {
  let value: unknown = doc.toJS();
  for (const key of path) value = value && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
  return value;
}

/**
 * A plugin's settings replace the ones written, each in place: a value changed on its own line keeps the comment on
 * it, one not given any more is removed, a new one added; none left removes the map.
 */
function setPluginSettings(doc: Document, path: string[], settings: Record<string, unknown>): void {
  if (!isMap(doc.getIn(path, true))) setIn(doc, path, doc.createNode({}));
  unshared(doc, path);
  const map = doc.getIn(path, true);
  if (!isMap(map)) return;
  map.items = map.items.filter((pair) => Object.hasOwn(settings, String(isScalar(pair.key) ? pair.key.value : pair.key)));
  for (const [name, value] of Object.entries(settings)) {
    unshared(doc, [...path, name]);
    const node = doc.getIn([...path, name], true);
    if (isScalar(node) && (value === null || typeof value !== "object")) {
      // The value changed, its comment kept; a tag or number format written for the old one (`!!str 2`, `0x2`) goes.
      node.value = value;
      node.tag = undefined;
      node.format = undefined;
    } else setIn(doc, [...path, name], doc.createNode(value));
  }
  if (map.items.length === 0) doc.deleteIn(path);
  // What the file now says is what was meant, or nothing is written.
  const written = jsAt(doc, path);
  const sorted = (value: unknown) => JSON.stringify(Object.entries((value ?? {}) as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  if (sorted(written) !== sorted(settings)) throw new HouseholdError("the plugin's settings would not read back from household.yaml as given: nothing was changed");
}

/** A lifecycle replaces the one written whole (null removes it); a long message is written as a block. */
function setPetLifecycle(doc: Document, path: string[], lifecycle: PetLifecycle | null | undefined): void {
  if (lifecycle === undefined) return;
  const lifecyclePath = [...path, "lifecycle"];
  if (lifecycle === null) {
    doc.deleteIn(lifecyclePath);
    return;
  }
  const node = doc.createNode(normalLifecycle(lifecycle));
  for (const item of isMap(node) ? node.items : []) if (isScalar(item.value) && typeof item.value.value === "string" && item.value.value.includes("\n")) item.value.type = Scalar.BLOCK_LITERAL;
  setIn(doc, lifecyclePath, node);
}

/** Setup is literal shell source: never trim it or interpret it as YAML. */
function setPetEnvironment(doc: Document, path: string[], fields: PetEnvironmentFields | null | undefined): void {
  if (fields === undefined) return;
  const environmentPath = [...path, "environment"];
  if (fields === null) {
    doc.deleteIn(environmentPath);
    return;
  }
  for (const key of ["setup", "onStart"] as const) {
    const script = fields[key];
    if (script === undefined) continue;
    if (script === null || script === "") {
      doc.deleteIn([...environmentPath, key]);
    } else {
      const node = doc.createNode(script);
      if (script.includes("\n")) node.type = Scalar.BLOCK_LITERAL;
      setIn(doc, [...environmentPath, key], node);
    }
  }
  const node = doc.getIn(environmentPath, true);
  if (isMap(node) && node.items.length === 0) doc.deleteIn(environmentPath);
}

/** The document as plain data. */
function plainOf(doc: Document, path: string): unknown {
  try {
    return doc.toJS();
  } catch (error) {
    const message = (error as Error).message;
    throw new OwnerError(`invalid YAML in ${path}: ${message.split("\n")[0]}${wildcardHint(message)}`);
  }
}

/** An unquoted `*.example.com`, `*` or `*:*` is a YAML alias (of `.example.com`, nothing, `:*`): it says to quote it. */
function wildcardHint(message: string): string {
  const wildcard = /^Alias cannot be an empty string|^Unresolved alias \(.*?\): ?(?:[.:]|$)/m.test(message);
  return wildcard ? ' (a wildcard host is quoted: "*.example.com", "*")' : "";
}

/** Drops the items of the list at `path` (by their value) that `drop` picks; the others keep their comments. */
/**
 * Drops the list's items `drop` takes, each judged by its value: an alias (`*name`) by the node it stands for, so a
 * name written through an anchor goes too (the anchor itself, elsewhere, stays for its other users).
 */
function removeItems(doc: Document, path: (string | number)[], drop: (value: unknown) => boolean): void {
  const node = doc.getIn(path, true);
  const valueOf = (item: unknown): unknown => { const resolved = isAlias(item) ? item.resolve(doc) : item; return isScalar(resolved) ? resolved.value : resolved; };
  if (isSeq(node)) node.items = node.items.filter((item) => !drop(valueOf(item)));
}

/** Where a house's allowlist (`allow`, the owner's) or its grants from chat (`granted`) are written. */
const networkList = (house: string, list: "allow" | "granted") => ["houses", house, "network", list];

/** The entries the owner wrote (`allow`), not the grants approved from chat. */
const ownEntries = (house: House): AllowEntry[] => house.network.allow.filter((entry) => entry.reach === undefined);

function appendItem(doc: Document, path: string[], text: string): void {
  const node = doc.getIn(path, true);
  if (isSeq(node)) node.items.push(doc.createNode(text));
  else setIn(doc, path, doc.createNode([text]));
}

/** Drops the list's entries for `endpoint`; whether there were any. */
function dropEndpoint(doc: Document, path: string[], endpoint: AllowEntry): boolean {
  const node = doc.getIn(path, true);
  if (!isSeq(node)) return false;
  const before = node.items.length;
  node.items = node.items.filter((item) => {
    // An alias (`*github`) is the value it stands for.
    const listed = parseAllowEntry(String(isNode(item) ? item.toJS(doc) : item).trim());
    return !listed || !sameEndpoint(listed, endpoint);
  });
  return node.items.length < before;
}

/** What an edit of the allowlist did: the entry as it is written (`formatAllowEntry`), and whether anything changed. */
export interface AllowlistEdit {
  household: Household;
  entry: string;
  changed: boolean;
}

/** An allowlist entry and how it is written; the schema's rule for it. */
function allowEntry(raw: string): { text: string; endpoint: AllowEntry } {
  const endpoint = parseAllowEntry(raw.trim());
  if (!endpoint) throw new HouseholdError(allowEntryError(raw));
  return { text: formatAllowEntry(endpoint), endpoint };
}

/** An owner as an edit names it: on a platform of one of `kinds`. */
function ownerOf(kinds: ChannelKinds, platform: string, raw: string): Owner {
  const id = raw.trim();
  if (!id || id.length > 64) throw new HouseholdError(`'${raw}' is not a person's id (a Telegram user id, …)`);
  const known = kindPlatforms(kinds).find((each) => each === platform.trim());
  if (!known) throw new HouseholdError(`unknown platform '${platform}' (known: ${ownerPlatformNames(kinds)})`);
  return { platform: known, id };
}

/** An owner's id in the config's list (a bare id, or `{id, note}`), read as the schema reads it. */
function itemOwnerId(item: unknown): string | undefined {
  const value = isMap(item) ? item.get("id") : isScalar(item) ? item.value : item;
  const found = ownerIdOf(value);
  return "id" in found ? found.id : undefined;
}

/**
 * A platform's owners written as one bare item (`telegram: 777`) become a list of it, its comment kept, so it can be edited as one.
 * Every owner write goes through here first: the list and each owner in it are made this workspace's own (`unshared`),
 * so adding, changing or removing an owner here never changes another workspace that shares them by YAML alias.
 */
/**
 * Removes the owner `id` from the platform's list at `path` (`ownerList` made it one); the platform's key goes with its
 * last owner, so no empty list is left behind (`signal: []`).
 */
function removeOwnerItem(doc: Document, path: string[], id: string): void {
  const before = doc.getIn(path, true);
  const had = isSeq(before) ? before.items.length : 0;
  removeItems(doc, path, (item) => itemOwnerId(item) === id);
  const after = doc.getIn(path, true);
  if (had > 0 && isSeq(after) && after.items.length === 0) doc.deleteIn(path);
}

function ownerList(doc: Document, path: string[]): void {
  unshared(doc, path);
  const items = doc.getIn(path, true);
  if (isSeq(items)) items.items.forEach((_item, index) => unshared(doc, [...path, index]));
  const node = doc.getIn(path, true);
  if (node === undefined || node === null || isSeq(node) || (isScalar(node) && node.value === null)) return;
  const list = doc.createNode([]);
  list.items.push(node as never);
  doc.setIn(path, list);
}

/** Sets or (null, "") removes an owner's note in place: a map keeps its other keys and comments; a bare id becomes a map only for a note. */
function setOwnerNote(doc: Document, path: string[], owner: Owner, note: string | null, house: string): void {
  ownerList(doc, path);
  const list = doc.getIn(path, true);
  const index = isSeq(list) ? list.items.findIndex((item) => itemOwnerId(item) === owner.id) : -1;
  if (!isSeq(list) || index < 0) throw new NotFoundError(`workspace '${house}' has no owner ${owner.platform} ${owner.id}`);
  const item = list.items[index];
  const said = note?.trim();
  if (isMap(item)) {
    if (said) item.set("note", said);
    else item.delete("note");
    return;
  }
  if (!said) return;
  const before = item as { commentBefore?: string | null; comment?: string | null };
  const next = doc.createNode(ownerItem(owner.id, said)) as typeof before;
  next.commentBefore = before.commentBefore;
  next.comment = before.comment;
  list.items[index] = next as never;
}

/** An owner as the list keeps it: its id bare, or with a note (trimmed; none when empty). */
function ownerItem(id: string, note?: string | null): unknown {
  const said = note?.trim();
  return said ? { id: idValue(id), note: said } : idValue(id);
}

/** An id as YAML keeps it: digits as a number (a Telegram id), anything else as a string. */
const idValue = (id: string): number | string => (/^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) ? Number(id) : id);

/** Appends to the list at `path` (comments of the other items kept), making the list if there is none. */
function append(doc: Document, path: string[], value: unknown): void {
  const node = doc.getIn(path, true);
  if (isSeq(node)) node.items.push(doc.createNode(value));
  else setIn(doc, path, doc.createNode([value]));
}
