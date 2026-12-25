import type { SubscriptionMarker } from "./agent";
import type { BackupData } from "./backup-data";
import type { AgentKey, Provider } from "./keys";
import type { Endpoint } from "./network-policy";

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
   * withdrawal in the log and sees to the key's bots (`app/subscription-keys.ts`): a keeper only publishes.
   */
  onToken(name: string, token: string | undefined): void | Promise<void>;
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
  /** When its current token runs out (renewed well before). */
  expiresAt: number;
  /** When the sign-in itself ends. */
  endsAt?: number;
  renewedAt?: number;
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
/** How far a sign-in VM's boot has got: getting its image (the first one downloads it), booting, its harness's login. */
export type SigninPhase = "image" | "booting" | "login";
/** Runs a command in a sign-in VM; one that hangs past `timeoutMs` counts as failed. */
export type SigninVmExec = (command: string[], stdin?: string, timeoutMs?: number) => Promise<{ ok: boolean; output: string }>;
/** A VM of a source's harness, booted for one sign-in or renewal and removed after. */
export interface SigninVm { exec: SigninVmExec; close(): Promise<void> }

/** The fields of a key a source saves. */
export interface SavedKey { provider: Provider; value: string; note: string }

/** The config's keys, as a source reads and saves its own. */
export interface CredentialKeys {
  find(name: string): Promise<AgentKey | undefined>;
  add(name: string, fields: SavedKey): Promise<void>;
  update(name: string, fields: SavedKey): Promise<void>;
}

/** What a source is started with. */
export interface CredentialSourceDeps {
  /** Its own folder (`CredentialSource.folder`, beside the config). */
  root: string;
  keys: CredentialKeys;
  /** Boots a VM of its harness reaching its `vmHosts` alone; absent: none boots here. `progress` hears each phase. */
  launch?(mode: SigninVmMode, progress?: (phase: SigninPhase) => void): Promise<SigninVm>;
  /** A key it saved takes effect (a reload); absent: the caller sees to it. */
  apply?(): Promise<void>;
  now?: () => number;
}

/** A sign-in under way that gives a link and waits for the code the person brings back. */
export interface PendingSignin { id: string; key: string; url: string; startedAt: number }
export interface SigninProgress { phase: SigninPhase; since: number; startedAt: number }

/** A sign-in by a link out and a code typed back: one per key at a time, each for a while. */
export interface CodeSignin {
  /** Starts key `key`'s sign-in and gives its link; a start for a key whose start is under way joins it. */
  start(key: string): Promise<PendingSignin>;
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
  cancel(): void;
}

/** A sign-in by a device code, entered in any browser. */
export interface DeviceSignin {
  /** Key `name`'s sign-in for a browser: resolves once its link and code are known. */
  start(name: string, note?: string): Promise<DeviceLogin>;
  /** The same at a terminal: its own prompts go to the terminal, `say` shows a line there. Resolves once saved. */
  inTerminal(name: string, say: (line: string) => void, note?: string): Promise<void>;
}

/** How a source mints a new sign-in. */
export type SigninMint = { readonly kind: "code"; readonly flow: CodeSignin } | { readonly kind: "device"; readonly flow: DeviceSignin };

/** A source started: what does the IO. */
export interface LiveCredentialSource {
  /** Keeps its keys' tokens fresh (refresh, renewal), publishing each as it is. */
  refresh: Keeper;
  /** Whose key `key`'s sign-in is; undefined when it holds none for it. */
  info(key: string): SigninInfo | undefined;
  mint?: SigninMint;
  /**
   * Forgets what it holds for a key that was removed (after any renewal of it): its folder in the source's, tokens
   * and all. Refuses a name that is no key's, never a path outside its folder.
   */
  forget?(key: string): Promise<void>;
  /** Today's reminder in its bots' chats that key `key`'s sign-in ends (`last`: the day of the one before). */
  reminder?(key: string, info: SigninInfo, now: number, last: string | undefined): { day: string; text: string } | undefined;
  /** Every job of it under way has ended (a shutdown waits: a renewal's tokens may be the only live ones until saved). */
  idle?(): Promise<void>;
  stop?(): Promise<void>;
}

/** A credential source as its harness declares it. */
export interface CredentialSource {
  /** Its name, and its records' (`<id>.reminded.v1.<key>`): never changes. */
  readonly id: string;
  /** The harness whose keys it keeps. */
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
   * How a new sign-in is made (its started `mint`'s kind), read without starting it: `code`, a link out and a code
   * typed back; `device`, a code entered at a link. Absent: no sign-in is made through it.
   */
  readonly connect?: SigninMint["kind"];
  /** What signing in through it means for the owner, said once before a sign-in starts (plain sentences). */
  readonly about?: readonly string[];
  /**
   * Its data in a backup (core/backup-data.ts), in its folder: `{key}` paths for its keys. `excluded`: a restored
   * Household signs in again (its keys say so).
   */
  readonly backup: BackupData;
  start(deps: CredentialSourceDeps): LiveCredentialSource;
}

/** Whether `key` names one of `source`'s sign-ins: a key of its provider whose value is its marker. */
export const namesSource = (source: Pick<CredentialSource, "provider" | "marker">, key: Pick<AgentKey, "provider" | "value">): boolean =>
  key.provider === source.provider && key.value.startsWith(source.marker.prefix);
