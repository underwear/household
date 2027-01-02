import type { SubscriptionMarker } from "./agent";
import type { BackupData } from "./backup-data";
import type { AgentKey, Provider } from "./keys";
import type { Endpoint } from "./network-policy";
import type { SigninSetup } from "./onboarding";
import { HouseholdError } from "./errors";
import { absolutePath } from "./harness-contract";
import { coreVariable, credentialOrEndpointName, HARNESS_ENV_NAME } from "./harness-env";

/*
 * Credential sources: where the value behind a harness's sign-in keys comes from. Such a key's value is a marker
 * (`SubscriptionMarker`), never a credential; its source mints the account's tokens (a sign-in), refreshes them, and
 * hands the current one over for the gateway, which puts it in on the key's own hosts only. A key no registered source
 * keeps, or one its source has no token for, gets none: its hosts stay closed ("no key for host"), and nothing a bot
 * holds is ever more than a placeholder.
 *
 * A harness adapter with a sign-in declares its use of its source (`AgentAdapter.accepts`); `app/agents.ts` registers
 * the source, and the rest of Household finds sources there, by their declaration alone. What a source declares here is
 * data and pure functions, read without starting it (a backup does); `start` gives what does the IO.
 */

/** What a source's keys are kept fresh with: its keys bots run on, and where their tokens go. */
export interface KeeperOptions {
  keys: AgentKey[];
  /**
   * A key's current token for the gateway; undefined when it has none any more. Whoever keeps the keepers says a
   * withdrawal in the log and sees to the key's bots (`app/source-values.ts`): a keeper only publishes. `expiresAt`
   * (epoch ms), when it says: once it has passed the token is withdrawn, and never written (one a reload staged too).
   */
  onToken(name: string, token: string | undefined, expiresAt?: number): void | Promise<void>;
  /** Fixed text only, never what the provider or the harness said. */
  log?(text: string): void;
  /**
   * A renewal of key `name` started (`true`) or has its outcome (`false`), each start ended once: a request on the key
   * while it has no token is held that long (briefly) instead of being refused at once.
   */
  renewing?(name: string, underway: boolean): void;
  /**
   * Whether a renewal may start now: asked synchronously right before the step that rotates a key's tokens (a VM booted
   * for it, a refresh started). False once Household is stopping: the keeper starts none, and schedules none (it is
   * about to be stopped); the stop waits only for the renewals already under way. Absent: always.
   */
  mayRenew?(): boolean;
  /**
   * Key `name` has no token and none comes until it is signed in again (its sign-in ended): a request on it is refused
   * at once, not told to try again. Lifted by the next renewal or token.
   */
  ended?(name: string): void;
  /**
   * Whether the reload that started it handed its keys over to it (`SourceOut.committed`): `true` once that reload's
   * commit made it the keeper in force (the gateway has what it published); `false` when the reload failed or a later
   * one replaced it first (it is being stopped). Handover only: the rest of that reload may still be running.
   * Absent: started outside a reload.
   */
  committed?: Promise<boolean>;
  /**
   * Whether that reload has finished, having committed (`SourceOut.reloaded`): `true` once `committed` is and the reload's
   * job is over; `false` whenever `committed` is. The first-look rule (p6-design.md §4.4, §4.6): no renewal that boots a
   * VM starts before this resolves `true`, whichever of its timers reaches one, since a sign-in VM is refused while the
   * reload it is asked from runs (its expiry and withdrawals never wait for it). Absent: as `committed`.
   */
  reloaded?: Promise<boolean>;
}
/**
 * Keeps a source's tokens fresh, the first ones ready when it resolves, until it is stopped. A token it published that
 * stops being usable (it ran out, its store went bad) is withdrawn when it does, and a renewal is tried at once, even
 * while failed renewals back off: the backoff applies again after that one. A keeper started meanwhile (a reload) has
 * published nothing yet, so it waits for the backoff as before.
 */
export type Keeper = (options: KeeperOptions) => Promise<{ stop(): void }>;

/** Whose a sign-in is, as its provider says, and until when (epoch ms): what the owner sees of it. */
export interface SigninInfo {
  email?: string;
  orgName?: string;
  subscriptionType?: string;
  /** When its current token runs out (renewed well before); 0 when not known. */
  expiresAt: number;
  /** When the sign-in itself ends. */
  endsAt?: number;
  renewedAt?: number;
  /** Why its token is served to no one now (a stored source's key: p68-design.md §3.6, A4), with its repair (`withheldWords`). */
  withheld?: SigninWithheld;
  /** Why no plugin keeps it now (its plugin off, failed, missing or replaced: GPT M6), in core's words; served to no one. */
  unavailable?: string;
}

/**
 * Why a stored sign-in's token is served to no one (p68-design.md §3.6, A4): a renewal's result waits to be checked
 * (`pending`), a check found it another account's (`foreign`), its files don't match its key (`mismatch`), a crash left
 * its data unfinished (`incomplete`), another copy of it with a sign-in of its own was saved outside Household beside a
 * renewal's and neither could be confirmed (`diverged`), or it couldn't be checked as Household started (`stuck`).
 */
export type SigninWithheld = "pending" | "unconfirmed" | "foreign" | "mismatch" | "incomplete" | "diverged" | "stuck";

/** What the owner is told of a withheld sign-in, with its repair (`again`: how to sign key `key` in again). */
export function withheldWords(state: SigninWithheld, again: string): string {
  switch (state) {
    // One text for every stored source (P6.9 M5): each checks on its own cadence, only while its plugin is on and a bot
    // uses the key; no source's retry arithmetic in it.
    case "pending": return `the renewed sign-in is waiting for a check; its bots get no answers meanwhile. Household retries automatically while the sign-in plugin is on and a bot uses this key; if it stays so, sign in again: ${again}`;
    // Its checks given up (`pending` and said ended by its keeper): one state, the same in status, the key view and the gateway.
    case "unconfirmed": return `couldn't confirm the account after its renewal (Household stopped checking): sign in again (${again})`;
    case "foreign": return `a renewal came back signed in to another account: it is kept aside and never used. Sign in again (${again}), or remove the key`;
    case "mismatch": return `its sign-in data doesn't match the key: sign in again (${again})`;
    case "incomplete": return `a crash left its sign-in data unfinished: sign in again (${again}), or remove the key`;
    case "diverged": return `another copy of this sign-in was saved outside Household while it renewed it, and Household couldn't confirm which of the two still works: both are kept and neither is used (checked again at the next start). Sign in again to be sure (${again}), or remove the key`;
    case "stuck": return `its sign-in data couldn't be checked as Household started: restart Household to check it again, or sign in again (${again}), or remove the key`;
  }
}

/** The account a new sign-in is of, as its provider says. */
export interface SigninAccount {
  email?: string;
  orgId: string;
  orgName?: string;
  subscriptionType?: string;
}

/** Throwaway sign-in VMs: one boots for a sign-in, or for a renewal, and goes after. */
export type SigninVmMode = "signin" | "renew";
/**
 * How far a sign-in VM's boot has got: waiting for one of its source's two places, getting its image (the first one
 * downloads it), booting, its harness's login.
 */
export type SigninPhase = "renewal" | "queued" | "image" | "booting" | "login";
/**
 * What a command in a sign-in VM runs under: `still`, asked synchronously right before it is spawned (false: nothing
 * runs, `unrun`); `signal`, its own abort (a removed key's renewal ended); `maxOutput`, the most bytes of each stream it
 * may print, counted before decoding (past it, or not UTF-8: it fails with nothing of its output).
 */
export interface SigninExecGuard { still?(): boolean; signal?: AbortSignal; maxOutput?: number }
/**
 * Runs a command in a sign-in VM; one that hangs past `timeoutMs` counts as failed. `unrun`: nothing was spawned (its
 * guard said no, or the VM was closed before it).
 */
export type SigninVmExec = (command: string[], stdin?: string, timeoutMs?: number, guard?: SigninExecGuard) => Promise<{ ok: boolean; output: string; unrun?: true }>;
/** A VM of a source's harness, booted for one sign-in or renewal and removed after. */
export interface SigninVm { exec: SigninVmExec; close(): Promise<void> }

/** The fields of a key a source saves. */
export interface SavedKey { provider: Provider; value: string; note: string }

/** The config's keys, as a source reads and saves its own. */
export interface CredentialKeys {
  find(name: string): Promise<AgentKey | undefined>;
  /** Adds key `name`. `still`, asked under the config's lock before anything is written: false refuses (`KeyEditRefused`). */
  add(name: string, fields: SavedKey, still?: () => boolean): Promise<void>;
  /**
   * Replaces key `name`'s fields. `replaces`, asked under the config's lock with the key as it is then: one it says no
   * to (another kind of key put there meanwhile, a pasted one) refuses the edit with `KeyKindChanged`; `still`, asked
   * there too: false refuses it (`KeyEditRefused`). Both edits tell their outcome by what they throw: `KeyKindChanged`
   * or `KeyEditRefused` (definitely refused, nothing published), `KeyEditUncertain` (its rename was asked for and not
   * told done); resolving means committed.
   */
  update(name: string, fields: SavedKey, replaces?: (current: AgentKey) => boolean, still?: () => boolean): Promise<void>;
}

/** A source's save refused: the key of its name became another kind meanwhile (a pasted key), never replaced by it. */
export class KeyKindChanged extends HouseholdError {
  constructor(name: string) { super(`key '${name}' became another kind of key while it was being signed in (a pasted key, say): the sign-in was not saved`); }
}

/**
 * A source's key edit (`CredentialKeys.add`/`update`) definitely refused before anything was published: household.yaml
 * is as it was (its rule refused the change, its lock was not had). Said in fixed words; the cause is the owner's log's.
 */
export class KeyEditRefused extends HouseholdError {
  constructor(name: string, readonly reason?: unknown) { super(`Household's config refused key '${name}' as it was (its note, say): it was not saved`); }
}

/** A source's key edit whose outcome can't be told (its write began and did not finish): it may be saved or not. */
export class KeyEditUncertain extends HouseholdError {
  constructor(name: string) { super(`key '${name}' may or may not have been saved: look at your keys before signing in again`); }
}

/** What a source is started with. */
export interface CredentialSourceDeps {
  /** Its own folder (`CredentialSource.folder`, beside the config). */
  root: string;
  keys: CredentialKeys;
  /**
   * Boots a VM of its harness reaching its `vmHosts` alone; absent: none boots here. `progress` hears each phase;
   * `signal` aborted: one still waiting for a place or booting is given up (rejects), one handed out already is not.
   */
  launch?(mode: SigninVmMode, progress?: (phase: SigninPhase) => void, signal?: AbortSignal): Promise<SigninVm>;
  /** A key it saved takes effect (a reload); absent: the caller sees to it. */
  apply?(): Promise<void>;
  /**
   * Why nothing of key `key` may be written now (p6-design.md §4.11): a removed key of that name whose sign-in is still
   * being deleted. Asked as a sign-in of that name starts, and again under its own lock right before its data and its
   * key are saved: words refuse it (a `HouseholdError` with them). Absent: never.
   */
  removing?(key: string): string | undefined;
  /**
   * Deletes key `key`'s folder in its own folder by core's checked rules (app: infra/plain-folder.ts): nothing followed
   * through a link, names matched exactly, a folder that is not a plain one (or one named in another case) refused with
   * words, never deleted through. Called by its `forget`, under its own lock for the key. Absent: its own removal.
   */
  removeKey?(key: string): Promise<void>;
  /**
   * File `file` (`auth.json`) of key `key`'s folder, read by core's checked rules (app: infra/key-folders.ts): plain
   * folders named exactly, a plain file with one name, no link followed, at most `max` bytes. Undefined: nothing there.
   */
  readKeyFile?(key: string, file: string, max: number): Promise<string | undefined>;
  /** File `file` of key `key`'s folder written whole or not at all, synced to disk, by the same rules. */
  writeKeyFile?(key: string, file: string, text: string): Promise<void>;
  /** File `file` of key `key`'s folder removed alone (a link as a link), by the same rules; its folder and siblings stay. */
  removeKeyFile?(key: string, file: string): Promise<void>;
  /** `readKeyFile`, at once (the key list is built in one go): the same rules; undefined when nothing usable is there. */
  readKeyFileSync?(key: string, file: string, max: number): string | undefined;
  /** Fixed words only (never what a provider, a harness or a VM said): Household's log, as a warning. */
  log?(text: string): void;
  /** What older builds left in its folder swept by core's checked rules (app: infra/legacy-sweep.ts); see `LegacySweepSpec`. */
  sweepLegacy?(spec: LegacySweepSpec, deps: LegacySweepDeps): Promise<void>;
  now?: () => number;
}

/**
 * What a source's older builds left in its folder, by verified name (infra/legacy-sweep.ts): `attempts`, entries of its
 * folder removed whole (never promoted); `scratch`, entries of a key's folder whose copy of the store (`scratchStore`, a
 * path inside) is removed when byte-identical to the key's `store` (or absent), else kept, renamed once to `keptPrefix…`.
 */
export interface LegacySweepSpec {
  attempts: RegExp;
  scratch: RegExp;
  store: string;
  scratchStore: readonly string[];
  keptPrefix: string;
  /** The most bytes of a store compared. */
  max: number;
}
export interface LegacySweepDeps {
  /** Holding key `key`'s store (the source's own lock for it). */
  lock<T>(key: string, job: () => Promise<T>): Promise<T>;
  /** Why key `key` is being removed: its folder is core's deletion's, left alone. */
  removing?(key: string): string | undefined;
  /** A distinct copy of key `key`'s store was kept: said once, in the source's fixed words. */
  kept?(key: string): void;
}

/** A removed key's renewals held by its deletion (`LiveCredentialSource.hold`). */
export interface RenewalHold {
  /** Ends the renewal of the key under way now (its VM or process closed): a deletion's cap has passed. */
  abort(): void;
  /** Renewals of the key may start again (the deletion is over, done or called off). */
  release(): void;
}

/** A sign-in under way that gives a link and waits for the code the person brings back. */
export interface PendingSignin { id: string; key: string; url: string; startedAt: number }
export interface SigninProgress { phase: SigninPhase; since: number; startedAt: number }

/** A sign-in by a link out and a code typed back: one per key at a time, each for a while. */
export interface CodeSignin {
  /**
   * Starts key `key`'s sign-in and gives its link; a start for a key whose start is under way joins it. `attempt`: the
   * caller's own id for it, where the flow takes one (a cancel by it before the link exists ends it).
   */
  start(key: string, attempt?: string): Promise<PendingSignin>;
  /** Hands the person's code to sign-in `id`; saves its key. */
  finish(id: string, code: string): Promise<SigninAccount>;
  cancel(id: string): Promise<void>;
  /** Ends key `key`'s sign-in, its link out or its start under way. */
  cancelKey(key: string): Promise<void>;
  /** The sign-in of key `key` waiting for its code, if one is. */
  waitingFor(key: string): PendingSignin | undefined;
  /** How far key `key`'s start has got, while it is under way. */
  progress(key: string): SigninProgress | undefined;
}

/** A sign-in under way by a device code: where to go and the code to enter there, and its end. */
export interface DeviceLogin {
  url: string;
  code: string;
  /** Resolves once the key is saved; rejects when the sign-in did not finish. */
  done: Promise<void>;
  /** Ends it, unless it has started saving: false then (too late: its outcome still comes). */
  cancel(): boolean;
}

/** A sign-in by a device code, entered in any browser. */
export interface DeviceSignin {
  /**
   * Key `name`'s sign-in for a browser: resolves once its link and code are known. `progress` hears each phase of its
   * start; `signal` aborted: the start is given up (its VM, still coming, closed when it does).
   */
  start(name: string, note?: string, options?: { progress?(phase: SigninPhase): void; signal?: AbortSignal }): Promise<DeviceLogin>;
}

/** How a source mints a new sign-in. */
export type SigninMint = { readonly kind: "code"; readonly flow: CodeSignin } | { readonly kind: "device"; readonly flow: DeviceSignin };

/** A source started: what does the IO. */
export interface LiveCredentialSource {
  /** Keeps its keys' tokens fresh (refresh, renewal), publishing each as it is. */
  refresh: Keeper;
  /** Whose key `key`'s sign-in is; undefined when it holds none for it. */
  info(key: string, value?: string): SigninInfo | undefined;
  mint?: SigninMint;
  /**
   * Forgets what it holds for a key that was removed: its folder in the source's, tokens and all, under its own lock
   * for that key (after any renewal of it; never beside a sign-in's save, which writes its data and its key in one step
   * under that lock). Refuses a name that is no key's, never a path outside its folder.
   */
  forget?(key: string): Promise<void>;
  /**
   * Holds key `key`'s renewals for its deletion (p6-design.md §4.11): none starts until released, and a renewal whose
   * VM is booting is closed before it hands anything in; `abort` ends the one under way.
   */
  hold?(key: string): RenewalHold;
  /** Every job of it under way has ended (a shutdown waits: a renewal's tokens may be the only live ones until saved). */
  idle?(): Promise<void>;
  /** Whether a renewal it dispatched (its tokens possibly rotated) has no outcome yet; absent: any job under way may have. */
  exchanging?(): boolean;
  /** Whether a store is being written right now (a renewal's rotated one, or a sign-in being saved): a stop lets it finish, bounded. */
  writing?(): boolean;
  /** Household is stopping: no new sign-in starts, and every one not saving yet is ended (at the stop's signal). */
  closeSignins?(): void;
  /**
   * Key `key` is being removed (whichever source's it was; called under the config's lock as the removal is written,
   * and again once it is confirmed): its sign-ins under way not saving yet end, and one saving publishes nothing (its
   * edit, later under that lock, is refused).
   */
  endSignins?(key: string): void;
  stop?(): Promise<void>;
}

/** A credential source as its harness declares it. */
export interface CredentialSource {
  /** Its name, and its records' (`<id>.reminded.v1.<key>`): never changes. */
  readonly id: string;
  /**
   * The harness whose keys it keeps: only that harness may declare a use of it, until a key-target source declares the
   * hosts its tokens may go to (P6.8), so a token never reaches another harness's wire. Its keepers are found by its id
   * (`keeperSources`); the harness names it in the log when its keeper fails. It chooses no image (`utility` does) and
   * no list (core lists every source).
   */
  readonly harness: string;
  /** Its keys' marker: the one its harness's use of it names (`SourceUse.marker`). */
  readonly marker: SubscriptionMarker;
  /** The provider of its keys. */
  readonly provider: Provider;
  /** What people sign in to through it, in messages. */
  readonly service: string;
  /** Its folder beside the config: one folder per key in it. */
  readonly folder: string;
  /** What a sign-in VM of its harness may reach (tunnelled, never intercepted); absent: it boots none. */
  readonly vmHosts?: readonly Endpoint[];
  /**
   * What its sign-in VMs are known to try and be refused, harmlessly (measured: a lookup the work does not need): such a
   * refusal is logged as an informational audit line, never a warning. Every other refusal stays one.
   */
  readonly vmExpectedMisses?: readonly Endpoint[];
  /**
   * The VM a sign-in or renewal boots (p6-design.md A.3, D21): the bundled, locked image of harness `image`, whatever
   * that harness's plugin's state; its user's `home`; `env` beside core's (core's `HOME`, proxy variables and
   * `HOUSEHOLD_UTILITY` come after it). Checked before any boots (`utilityProblem`).
   */
  readonly utility?: SourceUtility;
  /**
   * How a new sign-in is made (its started `mint`'s kind), read without starting it: `code`, a link out and a code
   * typed back; `device`, a code entered at a link. Absent: no sign-in is made through it.
   */
  readonly connect?: SigninMint["kind"];
  /** What signing in through it means for the owner, said once before a sign-in starts (plain sentences). */
  readonly about?: readonly string[];
  /** How setup offers its sign-in (the admin's setup and Keys, `house onboard`); absent: setup offers none. */
  readonly setup?: SigninSetup;
  /**
   * How many days before a sign-in ends its bots' chats are reminded, once a day, in core's words
   * (`app/signin-reminders.ts`); absent: never.
   */
  readonly remindDays?: number;
  /**
   * Its data in a backup (core/backup-data.ts), in its folder: `{key}` paths for its keys. `excluded`: a restored
   * Household signs in again (its keys say so).
   */
  readonly backup: BackupData;
  /**
   * A source whose sign-ins core stores for the registry's plugin of it (p68-design.md §2.1: its declaration built from
   * Household's shipped facts, `staticSource`): never started here; its plugin keeps its keys, core its files.
   */
  readonly stored?: true;
  /** Starts it (a built-in source's); absent for a stored one (its plugin does the IO). */
  start?(deps: CredentialSourceDeps): LiveCredentialSource;
}

/** The VM a credential source's sign-ins and renewals boot (`CredentialSource.utility`). */
export interface SourceUtility {
  /** The harness whose image it boots (`household-agent-<image>`): a bundled plugin's from its manifest, or core's. */
  readonly image: string;
  /** Its user's home in the guest: an absolute path. */
  readonly home: string;
  /** What it is told beside core's: names that are no proxy, none of core's, none reading as a key or an endpoint. */
  readonly env: Readonly<Record<string, string>>;
}

/** What core sets in a sign-in VM beside the harness's names (`PetPlane.runUtility`): its user's home, and anything of Household's own. */
const UTILITY_CORE_NAME = /^(?:HOME|HOUSEHOLD_.*)$/;

/**
 * Why a source's `utility` may not boot, or undefined (p6-design.md A.3): its home an absolute path; each of its `env`'s
 * names a variable's, none Household sets itself or that steers traffic (a proxy), none reading as a key, a token or
 * where requests go; each value printable text. Never a value in the words.
 */
export function utilityProblem(utility: SourceUtility): string | undefined {
  if (!absolutePath(utility.home)) return "its sign-in VM's home is an absolute path in the guest, without ..";
  const entries = Object.entries(utility.env);
  if (entries.length > 16) return "its sign-in VM's env names at most 16 variables";
  for (const [name, value] of entries) {
    if (!HARNESS_ENV_NAME.test(name)) return "its sign-in VM's env names a variable whose name is none";
    if (coreVariable(name) || UTILITY_CORE_NAME.test(name)) return `its sign-in VM's env names ${name}, which Household sets itself (or which steers its traffic)`;
    if (credentialOrEndpointName(name)) return `its sign-in VM's env names ${name}, which reads as a key, a token or where requests go`;
    if (typeof value !== "string" || value.length > 4096 || /[\0-\x1f\x7f]/.test(value)) return `its sign-in VM's env's ${name} is not printable text of at most 4096 characters`;
  }
  return undefined;
}

/** Whether `key` names one of `source`'s sign-ins: a key of its provider whose value is its marker. */
export const namesSource = (source: Pick<CredentialSource, "provider" | "marker">, key: Pick<AgentKey, "provider" | "value">): boolean =>
  key.provider === source.provider && key.value.startsWith(source.marker.prefix);
