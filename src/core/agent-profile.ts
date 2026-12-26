/**
 * What each kind of agent Household runs may do, in one place. A bot is the workspace's own; a sideworker and a
 * scout are helpers a bot starts, each in its own VM; a utility is a throwaway VM of Household's own (a Claude
 * sign-in). A pet carries its role in its helper fields (`Pet.sideworker`, `Pet.scout`); utilities are no pets.
 *
 * Which agent a caller of Household's MCP server is, and so what it may do, comes from one place: the `AgentDirectory`
 * of the agents Household has placed (`profileOfCaller`). A caller it does not know gets nothing, and neither does one
 * whose relay token was issued for another placement (`placementOf`) of the same name.
 *
 * Next:
 * - Workspace connectors: `connectors: "workspace"`, with a connection's status kept apart from the profile.
 * - B15: parent and disk ownership on agent records, an explicit authority for secrets, scout and utility egress
 *   told apart, and fields for the checks still written as `roleOf(pet) === "bot"` (the workspace features' tools,
 *   `featureEnabled`, among them, and the instructions and network grants that still ask the scout and sideworker services).
 */
export type AgentRole = "bot" | "sideworker" | "scout" | "utility";

/**
 * Which of Household's tools (MCP) a role gets, before each tool's own conditions (a workspace feature, a binding):
 * all of them, all but the ones listed, only the ones listed, or none.
 */
export type ToolAccess = { kind: "all" } | { kind: "except"; names: readonly string[] } | { kind: "allowlist"; names: readonly string[] } | { kind: "none" };

export interface AgentProfile {
  role: AgentRole;
  /** The bot that started it: a helper's, from its pet. */
  parent?: string;
  tools: ToolAccess;
  /** Whose network rules its traffic follows: its workspace's, or a policy of its own (a scout run's, a sign-in VM's). */
  network: "workspace" | "own";
  /** Whose connector connections it acts on: the ones it is bound to itself, its parent's, or none. */
  connectors: "own" | "parent" | "none";
  /** Whose memory it reads and writes. */
  memory: "own" | "parent" | "none";
  /** Whose host folders it mounts. */
  volumes: "own" | "parent" | "none";
  /** It has scheduled tasks of its own. */
  crons: boolean;
  /** It has scheduled restarts (`Pet.lifecycle`). */
  lifecycle: boolean;
  /** It is one of a channel's own bots, listed there in the config; a helper is in its parent's channels only while it runs. */
  listedInChannel: boolean;
  /**
   * Household's chat names `house bot attach` as a way to its harness session (a scout's says /stop alone). Only the
   * hint: the command reads the config, where no sideworker is, and needs a harness that can attach.
   */
  attachHint: boolean;
  /**
   * Where Household's posts for it that belong to no conversation go: the home of its own (`Pet.home`, else its first
   * private chat, else the web chat), or its place in the channel it was started from (a helper's origin). None for a
   * utility, which is in no chat.
   */
  home: "own" | "origin" | "none";
  /**
   * A turn on Household's internal messages (another agent's `house_send`, a parent's errand, Household's own notices)
   * shows live where its posts go: a helper's work is done in its thread. A bot's reminders and notices stay silent.
   */
  internalWorkShown: boolean;
  /**
   * An internal message it could not answer (Household restarted, a dialog in its terminal) is told, as a person's
   * would be: a sideworker's are the work its parent delegated over `house_send`, and that parent waits for an answer.
   */
  internalFailureTold: boolean;
}

/**
 * The only Household tools a scout has: to talk to its human (and send them files), reach the network, pass things
 * to its calling pet through its human, ask that pet for a secret, and say it is done. Its prompt names no others.
 */
export const SCOUT_TOOLS: readonly string[] = ["reply", "edit_reply", "react", "channel_format", "places", "send_file", "network_request", "network_list", "parent_send", "secret_ask", "scout_finish"];

/** The tools only a scout has: what it says to its calling pet and its human about its own run. */
export const SCOUT_ONLY_TOOLS: readonly string[] = ["parent_send", "secret_ask", "scout_finish"];

/**
 * The tools only a bot has: a helper does not set up the channel's widgets, change the saved environment, start
 * helpers of its own, ask for host folders, follow inboxes, or work with scouts and their drafts. (Scheduling tasks is
 * a bot's only too: the scheduled tasks plugin's tools are `for: "bot"`.)
 */
export const BOT_ONLY_TOOLS: readonly string[] = [
  "channel_tools", "channel_tool",
  "environment_update",
  "sideworker_spawn", "sideworker_profiles", "sideworker_close",
  "volume_request",
  "inbox_list", "inbox_history", "inbox_search",
  "capabilities", "capability_draft", "scout_draft",
  "scouts", "scouts_running", "scout_spawn", "scouts_ended", "scout_thread_delete", "scout_status", "scout_cancel", "scout_send", "scout_file", "scout_secret", "scout_secret_refuse", "scout_secret_escalate",
];

/** Each role's profile, without the parent of a helper (`profileOf` adds it). */
export const PROFILES: { readonly [R in AgentRole]: Readonly<AgentProfile> & { role: R } } = {
  bot: { role: "bot", tools: { kind: "except", names: SCOUT_ONLY_TOOLS }, network: "workspace", connectors: "own", memory: "own", volumes: "own", crons: true, lifecycle: true, listedInChannel: true, attachHint: true, home: "own", internalWorkShown: false, internalFailureTold: false },
  sideworker: { role: "sideworker", tools: { kind: "except", names: [...BOT_ONLY_TOOLS, ...SCOUT_ONLY_TOOLS] }, network: "workspace", connectors: "parent", memory: "parent", volumes: "parent", crons: false, lifecycle: false, listedInChannel: false, attachHint: true, home: "origin", internalWorkShown: true, internalFailureTold: true },
  scout: { role: "scout", tools: { kind: "allowlist", names: SCOUT_TOOLS }, network: "own", connectors: "none", memory: "none", volumes: "none", crons: false, lifecycle: false, listedInChannel: false, attachHint: false, home: "origin", internalWorkShown: true, internalFailureTold: false },
  // None of Household's tools. A sign-in VM (`household-auth`, `u-…`) never starts an agent session: it runs only Claude
  // Code's `auth login` and `auth status` commands, which load no MCP server.
  utility: { role: "utility", tools: { kind: "none" }, network: "own", connectors: "none", memory: "none", volumes: "none", crons: false, lifecycle: false, listedInChannel: false, attachHint: false, home: "none", internalWorkShown: false, internalFailureTold: false },
};

/** A pet's role, from its helper fields: a scout's and a sideworker's are set only on the helpers' runtime pets. */
export function roleOf(pet: { scout?: unknown; sideworker?: unknown }): "bot" | "sideworker" | "scout" {
  return pet.scout ? "scout" : pet.sideworker ? "sideworker" : "bot";
}

/** A pet's profile: its role's, with its parent when it is a helper. Pure: what the pet says it is. */
export function profileOf(pet: { scout?: { parent: string }; sideworker?: { parent: string } }): AgentProfile {
  const role = roleOf(pet);
  const parent = pet.scout?.parent ?? pet.sideworker?.parent;
  return { ...PROFILES[role], ...(role !== "bot" && parent !== undefined ? { parent } : {}) };
}

/** Whether a role's tool access lets it have the tool `name` at all; the tool's own conditions come on top. */
export function mayUseTool(profile: Pick<AgentProfile, "tools">, name: string): boolean {
  const { tools } = profile;
  switch (tools.kind) {
    case "all": return true;
    case "except": return !tools.names.includes(name);
    case "allowlist": return tools.names.includes(name);
    case "none": return false;
  }
}

/**
 * Whose memory `pet` of `house` uses, as `placed` has it: its parent's when it is placed as a helper that shares its
 * parent's, its own otherwise (a pet not among them too). From the placement, never from a helper service's records.
 */
export function memoryOwnerIn(placed: readonly PlacedAgent[], house: string, pet: string): string {
  const current = placed.find((item) => item.house === house && item.pet === pet);
  const profile = current && profileOf(current);
  return profile?.memory === "parent" && profile.parent !== undefined ? profile.parent : pet;
}

/**
 * The bot whose connector connections `pet` acts on: itself, when it may be bound itself; for one that uses its
 * parent's, that parent, while it is an enabled bot of `pets`. None for a disabled pet or one without connectors.
 */
export function connectorOwner(pet: { name: string; enabled?: boolean; scout?: { parent: string }; sideworker?: { parent: string } }, pets: readonly { name: string; enabled?: boolean; scout?: { parent: string }; sideworker?: { parent: string } }[]): string | undefined {
  if (pet.enabled === false) return undefined;
  const profile = profileOf(pet);
  if (profile.connectors === "own") return pet.name;
  if (profile.connectors === "none") return undefined;
  return pets.find(parent => parent.name === profile.parent && parent.enabled !== false && profileOf(parent).connectors === "own")?.name;
}

/**
 * The placement a relay token is issued for: an agent's role, and a helper's parent. The gateway's token registry
 * issues a new token when the placement of a name changes (a sideworker's name taken by a bot, say), and drops it when
 * the name is placed no more, so an old VM's token never serves the agent placed after it. Never `AMBIGUOUS_PLACEMENT`
 * (`core/egress.ts`), which no role is.
 */
export function placementOf(profile: Pick<AgentProfile, "role" | "parent">): string {
  return profile.parent === undefined ? profile.role : `${profile.role}/${profile.parent}`;
}

/** An agent Household has placed, as the directory reads it: who it is, and a pet's helper fields. */
export interface PlacedAgent {
  house: string;
  pet: string;
  scout?: { parent: string };
  sideworker?: { parent: string };
}

/** A token the gateway publishes: whose, the placement it was issued for, and its digest (its generation). */
export interface PublishedToken {
  house: string;
  pet: string;
  placement?: string;
  sha256: string;
}

/** A caller as the relay vouches for it: who, the placement its token was issued for, and which token it showed. */
export interface CallerIdentity {
  house: string;
  pet: string;
  placement?: string;
  generation?: string;
}

/**
 * The agents Household has placed, by the identity the relay authenticates them as (`house`, `pet`): its pets (bots,
 * and the sideworkers and scouts placed with them), and its own throwaway VMs (`utility`).
 */
export interface AgentDirectory {
  /**
   * What `caller` may do: its placed agent's profile, when it came with the token published for that agent now
   * (`generation`), issued for that placement (`placement`, `placementOf`). Undefined, so nothing, for a caller
   * Household has not placed, one placed twice, one whose token was issued for another placement or for none, and one
   * whose token is not the one published for its name now (revoked, even if its name was placed alike again since).
   */
  profileOfCaller(caller: CallerIdentity): AgentProfile | undefined;
}

/**
 * A directory of `pets` and `utilities`, with the `tokens` the gateway published for them at the same step. An
 * identity listed more than once (a bot configured by hand under a running helper's name, a utility's name taken) is
 * ambiguous, and gets no profile; so does one without a published token.
 */
export function agentDirectory(pets: readonly PlacedAgent[], utilities: readonly { house: string; pet: string }[], tokens: readonly PublishedToken[]): AgentDirectory {
  const key = ({ house, pet }: { house: string; pet: string }) => JSON.stringify([house, pet]);
  const profiles = new Map<string, AgentProfile | undefined>();
  const place = (identity: { house: string; pet: string }, profile: AgentProfile) => profiles.set(key(identity), profiles.has(key(identity)) ? undefined : profile);
  for (const pet of pets) place(pet, profileOf(pet));
  for (const utility of utilities) place(utility, PROFILES.utility);
  const published = new Map(tokens.map((token) => [key(token), token]));
  return {
    profileOfCaller: (caller) => {
      const profile = profiles.get(key(caller)), token = published.get(key(caller));
      if (profile === undefined || token === undefined) return undefined;
      const placement = placementOf(profile);
      return token.placement === placement && caller.placement === placement && caller.generation === token.sha256 ? profile : undefined;
    },
  };
}
