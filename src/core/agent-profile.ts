/**
 * What each kind of agent Household runs may do, in one place. A bot is the workspace's own; a sideworker and a
 * scout are helpers a bot starts, each in its own VM; a utility is a throwaway VM of Household's own (a Claude
 * sign-in). A pet carries its role in its helper fields (`Pet.sideworker`, `Pet.scout`); utilities are no pets.
 *
 * Next:
 * - B2: one `profileOfCaller(caller)` from one source (the placed agents) for every MCP check, failing closed for a
 *   caller it does not know; until then the MCP server takes roles from the scout and sideworker services, and an
 *   unknown caller (a sign-in VM's too) is answered as a bot is.
 * - Workspace connectors: `connectors: "workspace"`, with a connection's status kept apart from the profile.
 * - B15: parent and disk ownership on agent records, an explicit authority for secrets, scout and utility egress
 *   told apart, and fields for the checks still written as `roleOf(pet) === "bot"`.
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
}

/**
 * The only Household tools a scout has: to talk to its human (and send them files), reach the network, pass things
 * to its calling pet through its human, ask that pet for a secret, and say it is done. Its prompt names no others.
 */
export const SCOUT_TOOLS: readonly string[] = ["reply", "edit_reply", "react", "channel_format", "places", "send_file", "network_request", "network_list", "parent_send", "secret_ask", "scout_finish"];

/**
 * The tools only a bot has: a helper does not set up the channel's widgets, schedule tasks, change the saved
 * environment, start helpers of its own, ask for host folders, follow inboxes, or work with scouts and their drafts.
 */
export const BOT_ONLY_TOOLS: readonly string[] = [
  "channel_tools", "channel_tool",
  "cron_list", "cron_get", "cron_create", "cron_update", "cron_delete",
  "environment_update",
  "sideworker_spawn", "sideworker_profiles", "sideworker_close",
  "volume_request",
  "inbox_list", "inbox_history", "inbox_search",
  "capabilities", "capability_draft", "scout_draft",
  "scouts", "scouts_running", "scout_spawn", "scouts_ended", "scout_thread_delete", "scout_status", "scout_cancel", "scout_send", "scout_file", "scout_secret", "scout_secret_refuse", "scout_secret_escalate",
];

/** Each role's profile, without the parent of a helper (`profileOf` adds it). */
export const PROFILES: { readonly [R in AgentRole]: Readonly<AgentProfile> & { role: R } } = {
  bot: { role: "bot", tools: { kind: "all" }, network: "workspace", connectors: "own", memory: "own", volumes: "own", crons: true, lifecycle: true, listedInChannel: true, attachHint: true },
  sideworker: { role: "sideworker", tools: { kind: "except", names: BOT_ONLY_TOOLS }, network: "workspace", connectors: "parent", memory: "parent", volumes: "parent", crons: false, lifecycle: false, listedInChannel: false, attachHint: true },
  scout: { role: "scout", tools: { kind: "allowlist", names: SCOUT_TOOLS }, network: "own", connectors: "none", memory: "none", volumes: "none", crons: false, lifecycle: false, listedInChannel: false, attachHint: false },
  // None of Household's tools. Not consulted yet: the MCP server does not know a sign-in VM (`household-auth`, `u-…`)
  // and answers it as a bot, as any caller no helper service knows; B2 closes that.
  utility: { role: "utility", tools: { kind: "none" }, network: "own", connectors: "none", memory: "none", volumes: "none", crons: false, lifecycle: false, listedInChannel: false, attachHint: false },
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
