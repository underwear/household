/*
 * Owner requests (p5-design.md §3.9, D13): a bot's request for a host capability (a preview of a port of its VM, a
 * folder of this computer shared with bots) that core checks, shows on its own card and carries out. Core keeps both
 * services whole (app/previews.ts, app/volumes.ts) as owner-request kinds; a plugin with the registry grant
 * `owner-requests` reaches them only through `ctx.ownerRequests`, for a caller core handed it (app/plugin-host.ts). What
 * the services keep of such a request is who asked through which plugin (`Requester`): checked again before the card
 * is raised and at the owner's press, and what the plugin's turning off cancels.
 */

/** Who asked, through which plugin: what a request made through `ctx.ownerRequests` carries. */
export interface Requester {
  /** The plugin whose tool asked (its id): its turning off, or its failure, cancels the request (`endPlugin`). */
  plugin: string;
  /**
   * Why the request may not go on now, in words the owner's card and the bot are told ("the HTTP previews plugin was
   * turned off, so this was cancelled; nothing changed"): its plugin no longer on in the activation that asked, its
   * caller no longer placed, admitted or at the incarnation that asked. Undefined when it may.
   */
  problem(): string | undefined;
}

/** How a plugin's requests end as its run does: turned off by the owner, or failed. */
export type RequestsEnd = "off" | "failed";

/** What a plugin's requests still waiting are told as its run ends, and its previews open. */
export function endedWords(label: string, how: RequestsEnd): { pending: string; open: string } {
  const ended = how === "off" ? "was turned off" : "stopped working";
  return { pending: `the ${label} plugin ${ended}, so this was cancelled; nothing changed`, open: `the ${label} plugin ${ended}` };
}

/** The words a request is cancelled with at the press (or before its card) when its plugin is no longer on. */
export const pluginOffWords = (label: string): string => endedWords(label, "off").pending;
