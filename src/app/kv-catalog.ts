import { CHANNEL_KV_PREFIXES } from "./channels";

/**
 * Every key the records' key-value store is written under, by its prefix, in one place: what it is kept for (`scope`:
 * the whole Household, a workspace, a bot by its name, or a bot's incarnation), and what a bot's deletion does with
 * it (`forget`: the `BotScopes` scope that forgets the bot in it, or why it is kept). test/app/bot-deletion.test.ts
 * scans the source for keys built and fails on one this catalog does not declare, so a new store of a bot's cannot slip
 * past a deletion because no test happened to write it.
 */
export interface KvEntry {
  /** The key, or the start of every key, it declares (the longest that matches a key wins). */
  prefix: string;
  scope: "global" | "workspace" | "bot" | "incarnation";
  /** A `BotScopes` scope (`forgets`), or why nothing of a bot is to forget in it (`kept`). */
  forget: { forgets: string } | { kept: string };
}

const kept = (why: string) => ({ kept: why });
const forgets = (scope: string) => ({ forgets: scope });

/**
 * The keys of a plugin's own (`ctx.kv`, `p.<id>.`), and those each messenger channel keeps under its own prefix (its
 * places and widgets in its chat, the channel's, not a bot's), each declared as the others are (p4-design.md §2.3): no
 * catch-all prefix, so a key nothing declares fails the catalog's test, wherever in `src/` it is built.
 */
export const PLUGIN_AND_CHANNEL_STATE: readonly KvEntry[] = [
  { prefix: "p.", scope: "global", forget: kept("a plugin's own data (ctx.kv): what it keeps of a bot goes through its bots' data hook (botData), which a deletion runs") },
  ...CHANNEL_KV_PREFIXES.map((prefix): KvEntry => ({ prefix, scope: "workspace", forget: kept("a channel's own places and widgets in its chat: a bot's thread there is the channel's place for its name") })),
];

export const KV_CATALOG: readonly KvEntry[] = [
  { prefix: "agents.last-placement.", scope: "bot", forget: forgets("placement record") },
  { prefix: "approvals.unreadable.v1", scope: "workspace", forget: kept("connector writes from before the approvals' table that could not become a record, kept as they were for the owner") },
  { prefix: "agents.unreadable.v1", scope: "workspace", forget: kept("entries from before the agents' records that could not become one, kept as they were for the owner: house doctor counts them, house migrate forget-unreadable drops them") },
  { prefix: "capabilities.drafts.v1.", scope: "workspace", forget: forgets("capability drafts") }, // inert since v0.29 (app/old-scouts.ts), kept for going back
  { prefix: "capabilities.revisions.v1.", scope: "workspace", forget: kept("the owner's history of a capability (inert since v0.29, kept for going back): names the bot whose draft the owner applied; no bot reads it") },
  { prefix: "capabilities.tests.v1.", scope: "workspace", forget: kept("a capability's test results (from before v2, migrated; inert since v0.29)") },
  { prefix: "capabilities.tests.v2.", scope: "workspace", forget: kept("a capability's test results (inert since v0.29, kept for going back): no bot's") },
  { prefix: "chat.last-place.", scope: "bot", forget: forgets("chat places") },
  { prefix: "chat.message-floor.", scope: "workspace", forget: kept("where a workspace's message ids start: no bot's") },
  { prefix: "connectors.unreadable.v1", scope: "workspace", forget: kept("connector lists an older Household left that re-adoption could not read, kept verbatim for the owner: house doctor says so; no bot reads it") },
  { prefix: "credentials.", scope: "global", forget: kept("when keys and tokens changed, and which Household made: no bot's") },
  { prefix: "cron.timezone", scope: "global", forget: kept("the scheduled tasks' timezone") },
  { prefix: "deletions.", scope: "global", forget: kept("the deletions themselves: each ends with what it deletes") },
  { prefix: "destinations.v1.", scope: "workspace", forget: kept("the class of each address the owner typed for an inbox or a connection, fixed when the owner saved it: no bot's") },
  { prefix: "homes.attributed.v1", scope: "global", forget: kept("whether the homes from before owners were recorded were attributed (D-38): no bot's") },
  { prefix: "house.connectors.", scope: "workspace", forget: forgets("connector bindings") },
  { prefix: "house.connectors.mail.sends.", scope: "incarnation", forget: forgets("connector bindings") }, // as kept before the approvals' table: core's fifth step moves it there
  { prefix: "house.connectors.mail.used.", scope: "incarnation", forget: kept("hashed single-use request ids (as kept before the approvals' table: core's fifth step moves them there): say nothing, and a replacement's never match (they hash its own requests)") },
  { prefix: "house.connectors.writes.v1", scope: "incarnation", forget: forgets("connector writes") }, // as kept before the approvals' table: core's third step moves it there
  { prefix: "house.connectors.writes.used.", scope: "incarnation", forget: kept("hashed single-use request ids (as kept before the approvals' table: core's third step moves them there): say nothing, and a replacement's never match (they hash its own requests)") },
  { prefix: "house.inboxes.v1.", scope: "workspace", forget: forgets("inbox audiences") },
  { prefix: "household.migrations.v1", scope: "global", forget: kept("which migrations ran") },
  { prefix: "inboxes.renames.v1", scope: "workspace", forget: kept("inboxes' former names: no bot's") },
  { prefix: "network.temporary-grants.v1", scope: "bot", forget: forgets("network grants") },
  { prefix: "scouts.drafts.v1.", scope: "workspace", forget: forgets("scout drafts") }, // inert since v0.29 (app/old-scouts.ts), kept for going back
  { prefix: "scouts.legacy-notice.v1", scope: "global", forget: kept("whether the one-time notice of earlier releases' scouts was logged and dismissed: no bot's") },
  { prefix: "scouts.secret-access.v1.", scope: "workspace", forget: kept("the owner's \"Scouts may use\" record of a workspace's secrets: no bot's") },
  { prefix: "scouts.routines.v1.", scope: "workspace", forget: forgets("routines") }, // the owner's saved scouts: a deleted bot is taken off each (by its incarnation)
  { prefix: "scouts.routine-drafts.v1.", scope: "workspace", forget: forgets("routines") }, // bots' proposals: a deleted bot's go, and those listing it
  { prefix: "scouts.runs.v1", scope: "workspace", forget: kept("scout runs from before the agents' records (core's first migration moves them into the table `agents`, then removes the key)") },
  { prefix: "sideworkers.v1", scope: "workspace", forget: forgets("sideworker names") },
  ...PLUGIN_AND_CHANNEL_STATE,
];
