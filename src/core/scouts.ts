import { allowEntryError, formatAllowEntry, isAllowed, isIpLiteral, isWholeInternet, parseAllowEntry, type AllowEntry, type Endpoint } from "./network-policy";
import { isLocalName } from "./private-address";
import { houseFeatures, type HouseFeatures } from "./house-features";
import { HouseholdError } from "./errors";
import { block, SCOUTS_TAG, tagFreeJson } from "./tags";
import type { PostedNotice } from "./channel";
import type { RoutineRef } from "./routines";

/*
 * Scouts (v0.29, scouts v2.2): one standard scout. A bot writes the brief, names the network and the workspace secrets
 * it needs (as placeholders), and the data it knows (values); Household shows all of it on a Run card, freezes what the
 * owner approved (`ScoutDecision`), and starts a disposable VM that reports to the owner in its own thread. The named
 * scouts, capabilities, drafts and routine lists of earlier releases are inert (infra/legacy-scout-config.ts).
 */

/** A run has no time limit: like a sideworker, it runs until it finishes or its bot (or the owner) stops it. */
export interface ScoutResources { cpus: number; memoryMiB: number }
/** The harness every scout of a workspace runs on (`scoutAgent`). */
export interface ScoutAgent { agent: string; key: string; model?: string; reasoningEffort?: string; mode?: string }
/** Default VM size; maxScouts is accepted only for legacy callers and never enforced. */
export interface ScoutLimits { maxScouts?: number; cpus: number; memoryMiB: number }
export const DEFAULT_SCOUT_LIMITS: ScoutLimits = { cpus: 2, memoryMiB: 2048 };
export const scoutLimits = (house: { scoutLimits?: Partial<ScoutLimits> }): ScoutLimits => ({ cpus: house.scoutLimits?.cpus ?? DEFAULT_SCOUT_LIMITS.cpus, memoryMiB: house.scoutLimits?.memoryMiB ?? DEFAULT_SCOUT_LIMITS.memoryMiB });

/**
 * What one run is as its record keeps it: the harness, key, model and size it was approved on. Shaped as v0.28 read a
 * run's definition (`name`, `description`, `instructions`, `capabilities`), so an older release reads a new row
 * (amendment 11): a new run's are the standard scout's, with no capabilities.
 */
export interface ScoutRunDefinition extends ScoutAgent {
  name: string; title?: string; emoji?: string; description: string; instructions: string; capabilities: string[];
  resources: ScoutResources;
}
/** The one scout Household starts: its name, title and mark (a run's thread is "🧭 Scout #3"). */
export const STANDARD_SCOUT = { name: "scout", title: "Scout", emoji: "🧭", description: "Household's standard scout: a browser, the open internet, base tools, no context.", instructions: "" } as const;

/**
 * Where a run may go. `open`: any public host on ports 443 and 80. `limited`: only the named entries (exact names or
 * `*.domain`, each on its port), public addresses only. `all-ports`: any public host on any port, only on the owner's
 * own start. Every entry carries `reach: "public"` (amendment 1): a name that resolves to this machine or the local
 * network is refused by the proxy, whatever the entry.
 */
export type ScoutNetworkMode = "open" | "limited" | "all-ports";
export interface ScoutNetwork { mode: ScoutNetworkMode; entries: AllowEntry[] }
export const OPEN_PORTS: readonly number[] = [443, 80];
/** The most entries a limited network names. */
export const SCOUT_NETWORK_MAX = 32;
const PUBLIC = "public" as const;

/**
 * A run's network from a spawn's `network` argument: "open", "all-ports" (the owner only), or a list of entries. A
 * limited entry is a name, `name:port` or `*.domain[:port]`; refused: an IP address, a local name (localhost, one label,
 * `.local`, `.internal`…), and every whole-internet form (`*`, `*:port`, `*:*`, which "open" says instead).
 */
export function scoutNetworkOf(input: unknown, byOwner = false): ScoutNetwork {
  if (input === "open") return { mode: "open", entries: OPEN_PORTS.map((port) => ({ host: "*", port, reach: PUBLIC })) };
  if (input === "all-ports") {
    if (!byOwner) throw new HouseholdError("network: \"all-ports\" is for your human's own start only; ask for \"open\" (ports 443 and 80) or name the hosts");
    return { mode: "all-ports", entries: [{ host: "*", port: "*", reach: PUBLIC }] };
  }
  if (!Array.isArray(input)) throw new HouseholdError("network: \"open\" (public hosts on ports 443 and 80), or a list of hosts: [\"api.example.com\", \"shop.example.com:8443\", \"*.example.org\"]");
  if (input.length === 0) throw new HouseholdError("network: name at least one host, or ask for \"open\"");
  if (input.length > SCOUT_NETWORK_MAX) throw new HouseholdError(`network: at most ${SCOUT_NETWORK_MAX} hosts`);
  const entries = new Map<string, AllowEntry>();
  for (const item of input) {
    if (typeof item !== "string") throw new HouseholdError("network: each host is text (host, host:port or *.domain)");
    // One line each, refused before it is trimmed: a host is never kept with a line break in it.
    if (/[\r\n\v\f\u0085\u2028\u2029]/.test(item)) throw new HouseholdError("network: each host is on one line");
    const text = item.trim();
    const entry = parseAllowEntry(text);
    if (!entry) throw new HouseholdError(`network: ${allowEntryError(text)}`);
    if (isWholeInternet(entry)) throw new HouseholdError(`network: '${text}' is the whole internet: ask for "open" instead (ports 443 and 80)`);
    const name = entry.host.startsWith("*.") ? entry.host.slice(2) : entry.host;
    if (isIpLiteral(name)) throw new HouseholdError(`network: '${text}' is an address: a scout reaches hosts by name, on public addresses only`);
    if (isLocalName(name)) throw new HouseholdError(`network: '${text}' is this machine or the local network, which a scout never reaches`);
    entries.set(`${entry.host}:${entry.port}`, { host: entry.host, port: entry.port, reach: PUBLIC });
  }
  return { mode: "limited", entries: [...entries.values()] };
}

/** An entry as a card shows it, with its port and reach: `api.github.com:443 (public)`, `any host:80 (public)`. */
export const entryWords = (entry: AllowEntry) => `${entry.host === "*" ? "any host" : entry.host}:${entry.port === "*" ? "any port" : entry.port} (${typeof entry.reach === "object" ? "pinned" : entry.reach ?? "any"})`;

/** The image a run boots (scouts v2.1 §1.5): what the card shows and the run is frozen to, rechecked before its VM is made. */
export interface ScoutImage {
  /** What people call it ("standard scout image of Claude Code", `scoutImageLabel`). */
  label: string;
  /** The release it comes with. */
  release: string;
  /**
   * Its config digest, whole (`sha256:<64 hex>`), as the release's scout image lock pins it: its identity, what the run
   * is frozen to and what it is checked against (`sameScoutImage`). None when no release pins it: a checkout builds its
   * image itself (`built`).
   */
  digest?: string;
  /**
   * Its manifest digest for this computer's arch, whole, from the same pin: the one `house images`, `house doctor` and
   * microsandbox show, so what cards show (short, `imageWords`). Shown only, never what it is checked by. None on a run
   * from before it was kept: its config digest is shown instead.
   */
  manifest?: string;
  /** Built from this checkout, with no pinned digest: what the card says instead of one. */
  built?: "checkout";
}

/** What a run's image is called (`ScoutImage.label`): its harness's standard scout image (scouts v2.1 §1.5). */
export const scoutImageLabel = (harness: string) => `standard scout image of ${harness}`;
/** A digest as cards show it: `sha256:` and its first twelve hex digits. */
export const shortDigest = (digest: string): string => `sha256:${digest.replace(/^sha256:/, "").slice(0, 12)}`;
/** What a card says of an image's build: its short digest (`code` formats it), or that a checkout built it. */
export const IMAGE_BUILT_HERE = "built from this checkout, no pinned digest";
/** The digest people compare an image by: its manifest's, as `house images` shows it (its config's on an older run). */
export const shownDigest = (image: Pick<ScoutImage, "digest" | "manifest">): string | undefined => image.manifest ?? image.digest;
/** An image in words: its label, release and short digest (`shownDigest`), or that a checkout built it. */
export const imageWords = (image: ScoutImage, code: (text: string) => string = (text) => text): string => {
  const digest = shownDigest(image);
  return `${image.label} (v${image.release} · ${digest ? code(shortDigest(digest)) : IMAGE_BUILT_HERE})`;
};

/**
 * A workspace secret a run is approved to use, frozen at Run (amendment 3): the hosts it is filled in on are its own
 * hosts that the run's whole network reaches (the run's entries and its harness's providers), never more, for the whole
 * run, whatever is granted later; `unusable` are its hosts the network does not reach. `binding` is the digest of its
 * hosts, header, variable and source (app/scout-secret-access.ts): a rotation keeps it, any other change voids it.
 */
export interface ScoutSecretGrant { name: string; env: string; header: string; binding: string; hosts: Endpoint[]; unusable: Endpoint[] }

/** Of a secret's hosts, those `union` reaches (`usable`) and those it does not. */
export function usableHosts(hosts: readonly Endpoint[], union: readonly AllowEntry[]): { usable: Endpoint[]; unusable: Endpoint[] } {
  const policy = { kind: "allowlist" as const, allow: [...union] };
  return { usable: hosts.filter((host) => isAllowed(policy, host)), unusable: hosts.filter((host) => !isAllowed(policy, host)) };
}

/** The most values a run may get (kind 2: data its bot knows), and each one's length. */
export const SCOUT_VALUES_MAX = 16;
export const SCOUT_VALUE_LENGTH = 4096;
/** Past this many characters in total, the card flags the values as long. */
export const SCOUT_VALUES_LONG = 256;
/** A value's name: also its file's in the guest (`/run/household/secrets/<name>`). */
export const SCOUT_VALUE_NAME = /^[a-z][a-z0-9_]{0,31}$/;

/**
 * What the owner approved on the Run card (or started themself), frozen beside the run in memory (scouts v2.1 §2,
 * amendment 4): rechecked after every wait of its start and on every placement. It never widens.
 */
export interface ScoutDecision {
  /** The brief as the owner read it and the scout gets it: any value its bot passed masked in it, before the card. */
  task: string;
  /** Its bot wrote a value it passed into the task too: the card says it is masked there. */
  taskMasked?: true;
  network: ScoutNetwork;
  /** The harness's provider hosts the subject always adds, each with `reach: "public"`. */
  providers: AllowEntry[];
  secrets: ScoutSecretGrant[];
  values: { name: string; size: number }[];
  /** The digest of the values themselves (never kept): what the run delivers is what was approved. */
  valuesDigest: string;
  agent: ScoutAgent;
  resources: ScoutResources;
  image: ScoutImage;
  report: "pet" | "owner";
  channel: string;
  origin: string;
  /** The public id of the place it was asked from, and whether that is a built-in channel's own place (the web chat). */
  publicOrigin: string;
  ownPlace?: true;
  place: string;
  placement: "same" | "thread";
  parentIncarnation?: string;
}

/**
 * What a workspace still holds of earlier scouts (names and counts only, H7): inert since v0.29. Read by the legacy
 * reader; shown in the "Old scouts" list and the one-time notice, never offered to a bot or run.
 */
export interface LegacyScouts {
  /** Named scouts, each with its routine bots (bot names) when it has some. */
  scouts: { name: string; routine?: string[] }[];
  capabilities: string[];
  /** Capability keys that put a secret's value inside the VM (`via: vm`), dropped. */
  vmKeys: { capability: string; secret: string }[];
  /**
   * Every capability key, by the secret it names: v0.28 pauses a workspace whose capability key names a secret that is
   * gone or not restricted to it, so these secrets keep their legacy list, and showing or deleting one is confirmed.
   */
  keys: { capability: string; secret: string }[];
  /** The oldest form, a workspace's default scout, still there. */
  defaultScout: boolean;
}

/**
 * A run's secret as its owner reads it in its status: the hosts it is filled in on, those it is not (outside its
 * network), or that it is filled in nowhere: asked for, never usable, or no longer (`dropped`).
 */
export function secretHostsWords(entry: { name: string; hosts: readonly string[]; unusable: readonly string[]; dropped?: true }): string {
  if (entry.dropped) return `${entry.name}: no longer filled in`;
  if (!entry.hosts.length) return `${entry.name}: filled in nowhere (none of its hosts is in its network: ${entry.unusable.join(", ")})`;
  return `${entry.name} → ${entry.hosts.join(", ")}${entry.unusable.length ? ` (not ${entry.unusable.join(", ")}: not in its network)` : ""}`;
}

/** The capabilities of an earlier release whose keys name secret `name` in a workspace, each once. */
export const legacyKeyUsers = (legacy: LegacyScouts | undefined, name: string): string[] => [...new Set((legacy?.keys ?? []).filter((key) => key.secret === name).map((key) => key.capability))];
/**
 * The old scouts' capabilities a secret is tied to: those whose keys name it, and those its legacy list restricts it to.
 * v0.28 judges a variable within each (two keys on one, two secrets restricted alike on one): changing a tied secret's
 * variable is confirmed, as showing or deleting one an old key names is.
 */
export const oldScoutTies = (legacy: LegacyScouts | undefined, secret: { name: string; onlyForCapabilities?: readonly string[] }): string[] =>
  [...new Set([...legacyKeyUsers(legacy, secret.name), ...(secret.onlyForCapabilities ?? [])])];

/**
 * What showing or deleting a secret an old scout's capability key names means (`capabilities`), in the owner's words:
 * Household no longer runs it, but v0.28 pauses a workspace whose capability key names a secret that is gone or that
 * bots get. Said before it is done, and done only once confirmed.
 */
export const oldScoutSecretWords = (workspace: string, secret: string, capabilities: readonly string[]): string =>
  `An old scout used secret ${secret} (its capability ${capabilities.join(", ")}). Household no longer runs it, but going back to v0.28 would pause workspace ${workspace} until that is fixed.`;

/**
 * The scouts note as a bot gets it (the household-scouts block): sent at the start of a session, after compaction and
 * when it changes, as JSON lines. Empty while scouts are off. Never a name of an earlier scout.
 */
export function scoutsBlock(house: { features?: Partial<HouseFeatures> }, routines: readonly string[] = []): string {
  if (!houseFeatures(house).scouts) return "";
  const note = "Scouts, from Household: one standard scout in a disposable VM with a browser and base tools and no context about your human (skill household-scouts). Start one with scout_spawn({task, network}): network \"open\" (public hosts, ports 443 and 80) or the hosts it needs; secrets: names of workspace secrets your human allowed for scouts (scouts tool), filled in on their hosts; values: data you know that the task needs. Your human sees all of it on a Run card and presses Run. The scout reports to your human in its own thread; you get its status, and its report only if your human passes it. Routines are your human's saved scout briefs: routine_run({routine, params}) starts one on the same full Run card, and routine_draft proposes one for your human to save. This replaces any older scouts list.";
  // Names only (`NAME_PATTERN`): the routines this bot may use now; the scouts tool says what each takes.
  return block(SCOUTS_TAG, [tagFreeJson({ note, ...(routines.length ? { routines: [...routines] } : {}) })]) + "\n";
}

export type ScoutStatus = "waiting_approval" | "running" | "waiting_owner" | "done" | "failed" | "cancelled";
export type ScoutOutcome = "success" | "failed" | "blocked";
/**
 * A run's state in the owner's words, as its cards say it (never its record's code word): `preparing` is an approved
 * run still getting ready (its record says waiting_approval), as the Scouts page and `house scout status` say. An
 * outcome it finished with is kept with it (a run kept going after it finished blocked still says so).
 */
export function runStatusWords(run: { status: ScoutStatus; outcome?: ScoutOutcome }, preparing = false): string {
  const state = run.status === "waiting_approval" ? (preparing ? "getting ready" : "waiting for your Run")
    : run.status === "running" ? "working" : run.status === "waiting_owner" ? "waiting for you" : run.status === "cancelled" ? "stopped" : run.status === "failed" ? "failed" : "done";
  const outcome = run.outcome === "success" ? "succeeded" : run.outcome === "blocked" ? "blocked" : run.outcome === "failed" ? "failed" : undefined;
  return outcome && outcome !== state ? `${state} (it finished: ${outcome})` : state;
}
export interface ScoutFile { id: string; type: string; size: number; sha256: string }
/**
 * A run as its record keeps it (the agents' table, role scout). A row from an earlier release is kept exactly as read
 * (amendment 11): its fields below marked legacy stay, and nothing of it is dropped when it is written again.
 */
export interface ScoutRun {
  /** Captured at launch: a helper belongs to one conversation, never every channel of its parent. */
  channel?: string;
  originPlace?: string;
  place?: string;
  placement?: "same" | "thread";
  cleanupPending?: boolean; id: string; house: string; scout: string; parent: string; task: string; report: "pet" | "owner";
  status: ScoutStatus; outcome?: ScoutOutcome; createdAt: number; startedAt?: number; endedAt?: number;
  /** Which run of the workspace this is (1, 2, …): its thread is called "🧭 Scout #3". */
  number?: number;
  /** When its pet was last reminded that it idles; cleared by its next activity. */
  remindedAt?: number;
  infrastructure?: number; networkRequests?: {domain:string;status:string}[]; steps: number; actions: { at: number; tool: string; domain?: string }[];
  /**
   * `delivering`: approved, its value on its way into the VM (written before it goes); `given` once it arrived. One left
   * delivering by a failed write (or a restart) waits for a new decision: it is never delivered again on its own.
   * `lost`: given (or on its way) when its VM started again after a hold, so gone from its memory; asked for again, it
   * is pending again.
   */
  secretRequests: { key: string; status: "pending" | "delivering" | "given" | "refused" | "lost" }[];
  files: ScoutFile[]; definition: ScoutRunDefinition; reportText?: string;
  /** What `reportText` is written in: `html` (its channel's reply markup, `ReplyFormat.markup`); none, plain text as written. */
  reportFormat?: "html";
  /**
   * Its bot's incarnation as the run started (D-39): what the run gives its bot later (a message, a card's outcome, a
   * file) goes only to that one; deleted (and another made under its name) meanwhile, nothing does.
   */
  parentIncarnation?: string;
  /** Started by the owner (`house scout run`), not called by a pet: no Run card, its result is the owner's, and its pet hears nothing of it. */
  byOwner?: boolean;
  /** How many characters no one could see its task held: removed before its Run card showed it (and before the scout got it). */
  taskHidden?: number;
  /** What it runs on, in words (the run's view shows it). */
  runtime?: string;
  /** Registrable domains it reached, and when each was first seen: only counted for its pet, never named. */
  domains?: Record<string, number>;
  /** Its launch card in its pet's place, and that card's text: rewritten once its thread is there (a button to it), and when the thread goes. */
  announcement?: PostedNotice & { text: string };
  /** Its thread was deleted at its pet's request, with its human's yes (`deleteThread`). */
  threadDeleted?: boolean;
  /** Its network as approved: the mode and its entries as text (`entryWords`). Absent on a run from before v0.29. */
  network?: { mode: ScoutNetworkMode; entries: string[] };
  /** The workspace secrets it was asked with, by name (each usable or not: `secretHosts`). */
  secretNames?: string[];
  /**
   * Each of them as approved: the hosts it is filled in on (its own hosts its network reaches) and those it is not;
   * `dropped` once its human no longer allows it, or it was deleted, while the run went on. Absent before v0.29.
   */
  secretHosts?: { name: string; hosts: string[]; unusable: string[]; dropped?: true }[];
  /** The values its bot passed, by name and size (never the values). */
  values?: { name: string; size: number }[];
  /** The image it was approved on. */
  image?: ScoutImage;
  /**
   * Kept so v0.28 reads the row: [] on a new run. A run from before v0.29 holds the capabilities it was made of, as
   * they were (legacy, never used).
   */
  capabilities: unknown[];
  /**
   * The routine it was started from (scouts phase 2): its id, name and revision as the request was made, nothing of its slot
   * values (the task shows them, masked and cleaned once). Never the legacy `routine` flag: an older release reads a run
   * with this field as an ordinary run.
   */
  fromRoutine?: RoutineRef;
  /** Legacy (before v0.29): the named scout it was called by, whether it ran as routine, a Test install, a setup failure. */
  blueprint?: string; routine?: boolean; probe?: boolean; setupFailure?: string;
}

/** A run's network in words for lists: "open internet", "all ports", or its hosts. */
export function runNetworkWords(run: Pick<ScoutRun, "network">): string | undefined {
  if (!run.network) return undefined;
  if (run.network.mode === "open") return "open internet (ports 443 and 80)";
  if (run.network.mode === "all-ports") return "open internet, all ports";
  return `only ${run.network.entries.join(", ")}`;
}

/** An entry as text for a run's record. */
export const entryText = (entry: AllowEntry) => formatAllowEntry(entry);
