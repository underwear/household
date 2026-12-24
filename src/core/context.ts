/**
 * What Household sends with a bot's messages besides them: blocks of what changes too often for its instructions (its
 * core memory, a plugin's context, the workspace's scouts), each sent again only when it changed (`revision`). The blocks
 * go as a list, in order; this joins them: their texts one after another, their revisions in one, so a change to any of
 * them sends them all again (a bot told one anew is told the others too, after a compaction as after a change).
 */
export interface ContextBlock {
  revision: string | number;
  /** The block as the bot reads it (`block(tag, …)` and a line break), or "" for none now. */
  text: string;
}

/** The blocks in order, as one: an absent block counts as revision "-" and no text (core memory not written yet). */
export function joinContext(blocks: readonly (ContextBlock | undefined)[]): { revision: string; text: string } {
  return { revision: blocks.map((each) => (each === undefined ? "-" : String(each.revision))).join(":"), text: blocks.map((each) => each?.text ?? "").join("") };
}
