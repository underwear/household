import type { MessageRef } from "../core/channel";
import type { PetIdentity } from "../infra/agent-api";
import type { McpTool } from "../infra/mcp-server";
import { tagFreeJson } from "../core/tags";
import type { Delivery } from "./delivery";
import { HouseholdError } from "../core/errors";

export interface HouseMember { name: string; title?: string; parent?: string; enabled?: boolean }

/** Internal messages use the durable inbox, with sender identity supplied by Household. */
export class HouseMessages {
  constructor(private readonly members: (house: string) => HouseMember[], private readonly delivery: Pick<Delivery, "send">, private readonly publish?: (house: string, from: string, to: string, text: string) => Promise<void>) {}

  list(caller: PetIdentity): HouseMember[] {
    const members = this.members(caller.house);
    if (!members.some(member => member.name === caller.pet)) throw new HouseholdError("You are no longer in this workspace");
    return members;
  }

  async send(caller: PetIdentity, to: unknown, text: unknown, ref?: MessageRef) {
    if (typeof to !== "string" || !to) throw new HouseholdError("to must name a bot or sideworker in your workspace");
    if (typeof text !== "string" || !text.trim() || text.length > 32_000) throw new HouseholdError("text must contain 1–32000 characters");
    const members = this.list(caller);
    const target = members.find(member => member.name === to);
    if (!target) throw new HouseholdError("Recipient is not in your workspace; use house_members");
    if (to === caller.pet) throw new HouseholdError("Choose another bot or sideworker");
    if (target.enabled === false) throw new HouseholdError("Recipient is disabled");
    const { waiting, ...result } = this.delivery.send(caller.house, to, {
      origin: "internal",
      ...(ref ? { ref } : {}),
      text: `Household internal message. The sender is another agent, not your human. Reply with house_send if needed; do not post to Telegram unless asked.\n${tagFreeJson({ from: caller.pet, to, text })}`,
    });
    // Its recipient cannot run now: the message waits in its queue (why is the owner's, never told here).
    const said = waiting ? { ...result, unavailable: true, note: `${to} can't run right now: your message is kept, and reaches it once it can` } : result;
    // Posting is observational: the durable message is already queued. A failed mirror must not invite a duplicate send.
    try { await this.publish?.(caller.house, caller.pet, to, text); }
    catch { return { ...said, warning: "Message queued, but its chat copy could not be posted" }; }
    return said;
  }
}

export function houseMessageTools(messages: HouseMessages): McpTool<PetIdentity>[] {
  return [
    {
      name: "house_members",
      description: "List bots and sideworkers in your workspace, including their parent and enabled state. Use their name as house_send's recipient.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async call(caller) { return JSON.stringify(messages.list(caller)); },
    },
    {
      name: "house_send",
      description: "Send prose to another bot or sideworker in your workspace. Queued durably into their session, with a quoted copy in both harnesses’ chat threads. Household identifies you as sender. This does not wait for a reply.",
      inputSchema: { type: "object", properties: { to: { type: "string" }, text: { type: "string", maxLength: 32_000 } }, required: ["to", "text"], additionalProperties: false },
      async call(caller, { to, text }) { return JSON.stringify(await messages.send(caller, to, text)); },
    },
  ];
}
