import type { FeatureSwitches, PreviewSettings, RegisteredFeature } from "../core/house-features";
// The JSON the web UI gets from the daemon's API: types only, so web/ can import them without bundling any code.
import type { SecretSourceView } from "../core/secret-sources";
import type { AgentModel } from "../core/agent";
import type { ChannelKindSpec, PlatformSpec } from "../core/channels";
import type { Owner, SideworkerProfile } from "../core/household";
import type { Provider } from "../core/keys";
import type { SetupCatalog } from "../core/onboarding";
import type { AgentSetting } from "../core/agent";
import type { Allowance } from "../core/allowance";
import type { HostCapacity } from "../core/resources";
import type { TemporaryGrant } from "./network-requests";
import type { PetLifecycle } from "../core/lifecycle";
import type { CredentialView } from "../core/credentials";

export type { CredentialView } from "../core/credentials";

/**
 * A kind of channel: its platform, label, a line on it, its own fields (a form renders them as they are), and the plugin
 * whose kind it is (`plugin`: its setup is asked at `/api/plugins/<plugin>/setup/*`; none: core's own).
 */
export type ChannelKindView = Omit<ChannelKindSpec, "schema"> & { plugin?: string };
/** A platform: its label, and what an owner's id there is (a form renders it as it is; the check is the server's). */
export type PlatformView = Omit<PlatformSpec, "valid" | "botOf">;
/** An owner of a house, on a platform; what is wrong with it (an id that is not one of the platform's), or null. */
/**
 * An owner as the admin shows it. `unknownPlatform`: on a platform this build does not have (shown by its name only when
 * that is a plain name): kept as written, of no use, removed and never edited.
 */
export type OwnerView = Omit<Owner, "note"> & {
  note: string | null;
  problem: string | null;
  unknownPlatform?: true;
  /** What removing it names it by (`ConfigStore.ownerRef`): good until the config is written again. */
  ref: string;
};

export interface MeView {
  version: string;
  state: "starting" | "running";
  /** The agents a pet may run, with their models. */
  agents: AgentView[];
  /** The kinds of channel a house may have, with their fields. */
  channelKinds: ChannelKindView[];
  /** The platforms of those kinds (where owners are). */
  platforms: PlatformView[];
  /** The providers a key may be of. */
  providers: readonly Provider[];
  /** What setup offers for a model: the providers and the ways to give one a key (from the harnesses' and sources' declarations). */
  setup: SetupCatalog;
  /** Environment variable name prefixes the harnesses keep for themselves: no secret may take one (`envProblem`). */
  reservedEnv: readonly string[];
  /** How long a note (an owner's, a channel's, a key's) may be. */
  noteMax: number;
  /** The machine's CPUs and memory: the most one pet may be given, and what all of them share. */
  host: HostCapacity;
}

export interface AgentView {
  name: string;
  /** What people call it: «Claude Code». */
  label: string;
  /** What it is in a line, where a harness is chosen; null: it says none. */
  description: string | null;
  /**
   * The sign-in its account's connectors come with (a source it accepts with them): its service, and what the source
   * calls those connectors («claude.ai connectors»; null when it names none); null: no such sign-in.
   */
  accountSignin: { service: string; connectors: string | null } | null;
  /** Whether its running pet offers a read-only terminal snapshot. */
  terminal?: boolean;
  /** The fixed command `house bot attach` puts a person into its session with; absent: it has none. */
  attach?: readonly string[];
  models: readonly string[];
  defaultModel: string;
  dynamicModels?: boolean;
  /** Per-model options known without account discovery. */
  modelOptions?: AgentModel[];
  /** Its permission modes with how people call them, and the default (none: it has no modes; the form shows no field). */
  modes: { id: string; label: string; description?: string }[];
  defaultMode: string | null;
  /** Its own settings (a field each, drawn from the description; none: no fields). */
  settings: AgentSetting[];
  /** The providers whose keys it runs on. */
  providers: readonly Provider[];
}

export interface AgentModelsView {
  models: AgentModel[];
  source: "live" | "cache" | "default";
}

/** A key the pets may run on, as the Keys page shows it: never its value (write-only: a form replaces it), only what tells it apart. */
export interface KeyView {
  name: string;
  provider: Provider;
  /** What kind of key it is (`subscription`, `API key`), as an agent of its provider tells; null when none can. */
  kind: string | null;
  /** Its value described: last four, length, fingerprint. */
  credential: CredentialView;
  /** When it was added and its value last replaced (epoch ms); null where Household cannot tell (saved before it kept times). */
  createdAt: number | null;
  updatedAt: number | null;
  note: string | null;
  /** `house/pet` of each pet that names it. */
  pets: string[];
  /** The houses whose pets may run on it; null: every house. */
  houses: string[] | null;
  /** A subscription's: whether its pets go on past its allowance, billed apart (off: the gateway refuses them until it starts over). */
  allowOverage: boolean;
  /** What its provider last said is left of it (the gateway's meter); null when it never said (an API key, no request yet). */
  allowance: Allowance | null;
  /** Its account's own connectors can reach its bots (a sign-in's key), or not (a pasted token, an API key). */
  accountConnectors: boolean;
  /** A sign-in Household holds: whose, and until when (epoch ms); null for a pasted key. */
  signin: SigninView | null;
  /** The credential source whose sign-in it is (its marker names it), signed in again through it; null for a pasted key. */
  source: string | null;
  /**
   * Why no bot can run on it, when that is the key's own fault: its provider is one no harness of this Household takes
   * (then `provider` is its name only when that is a plain name, and nothing of its value is shown). Absent otherwise.
   */
  problem?: string;
}

/** A sign-in as the owner sees it: the account, its current token's end (renewed before), the sign-in's end. */
export interface SigninView {
  email: string | null;
  orgName: string | null;
  subscriptionType: string | null;
  /** When its current token runs out (renewed well before); 0 when not known. */
  expiresAt: number;
  endsAt: number | null;
  renewedAt: number | null;
  /** Why its token is served to no one now (p68-design.md §3.6, A4); null: served as kept. */
  withheld: "pending" | "unconfirmed" | "foreign" | "mismatch" | "incomplete" | "diverged" | "stuck" | null;
  /** That, in words, with its repair; null when not withheld. */
  problem: string | null;
}

/** A code sign-in under way, as the old routes answer it (TODO(v0.24): goes with them): the link to open; the code it shows goes back with `id`. */
export interface CodeSigninView {
  id: string;
  url: string;
}

/** A code sign-in's start while its VM comes up, as the old routes answer it (TODO(v0.24): goes with them). */
export interface CodeSigninProgressView {
  progress: { phase: "renewal" | "queued" | "image" | "booting" | "login"; since: number; startedAt: number } | null;
  /** Its link is out, waiting for the code. */
  waiting: boolean;
}

/** A credential source that makes sign-ins (`GET /api/sources`): its id, what people sign in to, and how. */
export interface SigninSourceView {
  id: string;
  service: string;
  /** `code`: a link out, then the code it shows typed back; `device`: a code entered at a link. */
  flow: "code" | "device";
  /** What signing in through it means, said before a sign-in starts. */
  about: string[];
  /** Where its service says what to allow when it refuses the sign-in (an https address): the terminal says it on a failure. */
  help?: string;
}

/** A sign-in started (`POST /api/sources/:id/signin`): its id, the link to open and, for a device sign-in, the code to enter there. */
export type SourceSigninView =
  | { id: string; key: string; flow: "code"; url: string }
  | { id: string; key: string; flow: "device"; url: string; code: string };

/**
 * Key `key`'s sign-in through a source (`GET /api/sources/:id/signin/:key`): `starting` while a link is on its way (with
 * how far), `waiting` for the code (code) or for the person (device), `done` or `failed` (device); `none` when none is
 * under way. `id`: the sign-in it is, when it has one.
 */
export interface SourceSigninStateView {
  flow: "code" | "device";
  id: string | null;
  status: "none" | "starting" | "waiting" | "done" | "failed";
  progress: { phase: "renewal" | "queued" | "image" | "booting" | "login"; since: number; startedAt: number } | null;
  error?: string;
}

/** A write to the keys' answer: the keys after it. */
export interface KeysView {
  keys: KeyView[];
  /** Removed keys' sign-ins still being deleted (key, source, why), as `house status` and `house doctor` say them. */
  signinDeletions?: { key: string; source: string; why: string }[];
  /** Saved, but Household is still applying it (a bot starting holds every reload); it goes on by itself. */
  applying?: true;
}

/** An owner's secret as the web UI shows it: never its value (write-only, as the keys'), only what tells it apart. */
export interface SecretView {
  name: string;
  /** "Hide from bots": no bot or sideworker gets even its placeholder. */
  hiddenFromBots: boolean;
  /** "Scouts may use": whether a bot may name it on a scout's Run card (`unavailable`: a credential source's, never). */
  scouts: "on" | "off" | "unavailable";
  /**
   * The old scouts' capabilities whose keys name it (inert since v0.29): v0.28 pauses a workspace whose capability key
   * names a secret that is gone or that bots get, so showing or deleting it is confirmed (`oldScoutSecretWords`).
   */
  oldScouts?: string[];
  /**
   * The old scouts' capabilities it is tied to (`oldScoutTies`: those keys', and its own list's): v0.28 judges its
   * variable within each, so a new variable is confirmed.
   */
  oldScoutTies?: string[];
  /** Its value described: last four, length, fingerprint (nothing, for one a credential source gives). */
  credential: CredentialView;
  /** Where its value comes from when a plugin's credential source gives it ("from GitHub App"), and whether it gets one now. */
  source?: SecretSourceView;
  /** When it was added and its value last replaced (epoch ms); null where Household cannot tell. */
  createdAt: number | null;
  updatedAt: number | null;
  hosts: string[];
  header: string;
  env: string;
  /** What its pets hold in its place. */
  placeholder: string;
  note: string | null;
}

/** A bot that does not run as configured: what it needs, and why, as its owner is told. */
export interface PetAvailability {
  /** `kept`: what it runs on is not working, and it is kept exactly as it was (its VM left as it is, its messages waiting). */
  state: "unavailable" | "last-working" | "kept";
  /** What it needs: its harness, model, reasoning effort, permission mode, settings, key, or its bot (a sideworker's). */
  needs: string;
  reason: string;
}

export interface PetView {
  sideworker?: { parent: string; cwd: string; parentHome?: string; branch?: string };
  cpus?: number;
  memoryMiB?: number;
  enabled?: boolean;
  name: string;
  /** Its name in the chat. */
  title: string;
  /** The config's title, if it sets one (else the title is the name's). */
  ownTitle: string | null;
  /** How people see it named: its emoji and title ("🐾 Sibling"). */
  display: string;
  /** Its mark before its title (the default when the config sets none). */
  emoji: string;
  /** The config's emoji, if it sets one. */
  ownEmoji: string | null;
  aliases: string[];
  /** Its agent, model and permission mode, the defaults resolved (mode null: its agent has none). */
  agent: string;
  model: string;
  /** Null leaves the native model default unchanged. */
  reasoningEffort?: string | null;
  /** Its agent's own settings the config sets (`AgentView.settings` says which exist). */
  settings: Record<string, string>;
  /** Its scheduled restarts, as configured; null when it has none. */
  lifecycle?: PetLifecycle | null;
  mode: string | null;
  /** The key it names (`pets.<p>.key`); null when it names none (a problem). */
  key: string | null;
  /** What is wrong with its agent, model or key; null when nothing is. */
  problem: string | null;
  /** Docker's state word for its container, or `missing` (`unavailable`: it cannot run as configured, see `availability`). */
  state: string;
  /**
   * How it runs, when not as configured: `unavailable` (it cannot run: stopped, everything of it kept) or `last-working`
   * (it runs on its last working model or reasoning effort), each with what it needs and why. Null when it runs as configured.
   */
  availability?: PetAvailability | null;
  /** The home the config sets (`web`, or a channel's chat), if it sets one. */
  home?: string;
  /** Where its Household posts that belong to no conversation go now: its channel's id and name; `default`: by no home set (or one that cannot be). Null when not known. */
  homePlace?: { channel: string; name: string; default: boolean } | null;
}

/** A host the house's pets reach: `host` (port 443) or `host:port`. */
export interface AllowView {
  host: string;
  /** Reachable because a pet's agent needs it (Household adds it), not from the allowlist: not removable. */
  byAgent: boolean;
  /** Reachable because this secret of the house's names it (Household adds it): not removable here. */
  bySecret?: string;
  /** Approved for good from a pet's request in chat (`network.granted`): reaches public addresses only. */
  granted?: boolean;
}

/** A chat the house is in, as the config lists it. */
export interface ChannelView {
  kind: string;
  /** Its kind's platform (its icon is the platform's). */
  platform: string;
  /** Its kind's label («Telegram Bot DM (threaded)»). */
  label: string;
  /**
   * What names it in the admin's and the CLI's edits (`channelRef`): its place and a digest of what it is, so an edit
   * reaches this one channel as it is now, never another of the same chat. Opaque.
   */
  id: string;
  /** The config's name, or its kind's. */
  name: string;
  /** The config's name, if it sets one. */
  ownName: string | null;
  /** The owner's note on it (for them only: never told to a pet). */
  note: string | null;
  /** Its kind's own fields, by key, in the kind's order; a secret one (a bot token) is always empty: see `secrets`. */
  fields: Record<string, string>;
  /**
   * Its secret fields that are set (a bot token), by key, described: never their values. A token its service issued
   * or Household generated shows its last four and fingerprint; one typed by hand only its length. With when it was
   * set and last replaced, as Household saw it (null: not known).
   */
  secrets: Record<string, CredentialView & { createdAt: number | null; updatedAt: number | null }>;
  /** How its fields that say what they are show (the bot token: its bot's @username), by key; null when not such a value. */
  shown: Record<string, string | null>;
  /** Its chat (its kind's `chat` field): what names it, the API's id for it. */
  chat: string;
  /** Names of the pets placed in it. */
  pets: string[];
  /** The pet that gets what is addressed to none; none for a channel without pets. */
  default: string | null;
  /** General's messages are forwarded to the default bot's own thread (kinds with `forwardsGeneral`). */
  forwardGeneral: boolean;
  /** Why it is not open (its token not a bot's, …); null when it is. */
  problem: string | null;
  /**
   * This Household cannot read it as the config has it: `kind`, its kind is none it has (a messenger removed, a config
   * from a newer Household): shown as written, closed, and read-only (it can be removed, not edited); `plugin`, its
   * kind's plugin failed while reading it: the same until the plugin reads it again; `fields`, its kind does not take
   * its settings (its workspace is paused until they are fixed). Absent when it can.
   */
  unavailable?: "kind" | "plugin" | "fields";
  /** Of one unavailable because the plugin its kind is of is installed but not on: that plugin, and whether it is failed. */
  needs?: { id: string; label: string; failed?: true };
  /**
   * Of one whose kind refuses its settings (`unavailable: "fields"`): what is wrong, each by the field it is about (its
   * key; null for the channel as a whole, a field its kind doesn't have) and in the kind's words, holding no value.
   * Its `fields` and `chat` then hold only what the kind took (no secret); a refused one is empty.
   */
  issues?: { field: string | null; message: string }[];
}

/** A workspace switch as `GET /api/features` lists it: one of Household's own, or a plugin's. */
export type FeatureView = RegisteredFeature;

export interface HouseView {
  /**
   * Its revision as this view was read (G2 v4.1): its deletion carries it, refused once the workspace was deleted or made
   * again under its name since. None while Household's records can't be read.
   */
  revision?: string;
  resources?: WorkspaceBudgetView;
  /** Its switches: Household's own features, then those of the plugins on (`FeatureRegistry.switches`). */
  features?: FeatureSwitches;
  preview?: PreviewSettings;
  sideworkerProfiles?: SideworkerProfile[];
  /**
   * The revisions of what its pages save whole (its budget's is in `resources`) (`ConfigStore.partRevision`): each save gives its own back, and is refused
   * once that part changed since (a stale page never writes over a newer change).
   */
  parts?: { features: string; sideworkerProfiles: string };
  name: string;
  /** The allowlist, then the hosts its pets' agents add. */
  allow: AllowView[];
  /** Owner-approved short grants, separate from permanent config entries. */
  temporary?: TemporaryGrant[];
  /**
   * Why it is paused: its config as written cannot apply (an owner its platform cannot have, more than its budget), so
   * its bots wait, stopped, and nothing of it is open until it is fixed. Absent when it applies.
   */
  paused?: string;
  /** The house's owners, each on a platform. */
  owners: OwnerView[];
  channels: ChannelView[];
  pets: PetView[];
}

/** A shared host folder, as the Volumes pages show it. */
export interface VolumeView {
  name: string;
  /** The host folder. */
  path: string;
  access: import("../core/volumes").VolumeAccess;
  bots: string[];
  note: string | null;
  /** Where its bots see it: /volumes/<name>. */
  target: string;
  /** Whether the folder can be mounted now: not when it is gone (an unplugged disk) or no longer the plain folder that was shared. */
  present: boolean;
  /** Why it is not mounted: `missing`, or `unsafe` (its path is a link now, or leads into Household's own data); null when it can be. */
  /** `protected`: it overlaps Household's or microsandbox's own folders (msb's storage moved there, say): its bots are not started. */
  problem: "missing" | "unsafe" | "protected" | null;
  /** Its revision in the config as read: a save gives it back, and is refused once the volume changed since. */
  revision: string;
}

/** A bot's home: Household's own, shown so the owner sees what is where; never edited here. */
export interface HomeView {
  bot: string;
  /** The bot a sideworker works for; none for a bot. */
  parent: string | null;
  /** On this computer. */
  hostPath: string;
  /** In its VM. */
  guestPath: string;
  /** The sideworkers that also see it (their parent's home), and where. */
  sharedWith: { bot: string; at: string }[];
}

/**
 * A workspace's budget as its Resources page reads it, with the revision of the budget in the config (a save gives it
 * back, as `HouseView.parts`); Household's answers always have it.
 */
export type WorkspaceBudgetView = import("../core/resources").WorkspaceBudget & { revision?: string };

export interface VolumesView {
  volumes: VolumeView[];
  homes: HomeView[];
}

/** A write's answer: the house after it (not for a delete). */
export interface WriteView {
  house?: HouseView;
  /** Saved, but Household is still applying it (a bot starting holds every reload); it goes on by itself. */
  applying?: true;
  /**
   * A workspace features save, once applied: how many of its previews (links open, cards waiting) the reload that applied
   * it closed, as that reload counted them. None while it is still being applied.
   */
  previews?: { closed: number };
  /** Removed, but these bots' VMs could not be deleted yet: each reload tries again (Household's log says why). */
  deleting?: string[];
  /** What became of each deletion a removal asked, resource by resource. */
  outcomes?: import("./deletions").DeletionOutcome[];
  /** Removed from household.yaml; their VMs' deletion waits for the owner's confirmation. */
  unconfirmed?: string[];
  /** Waiting behind a reload under way: the removal runs after it (HTTP 202). */
  queued?: true;
  /**
   * The plugins (by label) that keep bots' data and are off: what each keeps of the deleted bots is archived and cleared
   * when it is next on (p3-design.md §6.5).
   */
  later?: string[];
  /** The same plugins, each with its id (what `house plugin pending <id>` takes); `removed`: a local one whose code was removed. */
  laterPlugins?: { id: string; label: string; removed?: true }[];
  /**
   * Saved, and the workspace's config as written still pauses it (a problem the write did not add, typed in by hand):
   * why. Its bots wait until that is fixed.
   */
  paused?: string;
  /** An inbox saved: where its source is reached, as classified by this save (p5-design.md §3.6). */
  destination?: import("../core/house-inboxes").InboxDestinationView;
  /** A workspace deleted after its credential source accounts were removed: exactly which (`AccountsOutcome`). */
  accounts?: import("../core/secret-sources").AccountsOutcome;
  /** Saved, but part of what was asked with it was not (a new secret's "Scouts may use"): what, and what to do. */
  warning?: string;
}

/** A device sign-in started, as the old routes answer it (TODO(v0.24): goes with them): where to go and the code to enter there. */
export interface DeviceLoginView {
  id: string;
  url: string;
  code: string;
}

/** A messenger's new bot checked for the setup, and the wait for its first message (by `id`): its plugin's setup's answer. */
export interface BotListenView {
  id: string;
  bot: string;
}

export type { ListenStatus as BotListenStatus } from "./onboarding";
export type { LoginStatus as DeviceLoginStatus } from "./source-signins";

/** A list of the chats a bot sees, started (`POST /api/houses/:h/chat-watches`): its id, and the bot as its kind shows it (its @username), never its token. */
export interface ChatWatchStartView {
  id: string;
  bot: string;
}

export type { ChatWatchStatus, ChatWatchView, ShownChat } from "./chat-watches";
