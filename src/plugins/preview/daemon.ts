import type { Contributions, Described, FeatureSpec, PluginContext, PluginLib, PluginOwnerRequests, PluginTool } from "../../plugin-api/index.ts";
import { PREVIEW_PROMPT } from "./prompt.ts";

/*
 * HTTP previews, a bundled plugin (p5-design.md §4.5, D13): a bot shows its owner a web app from its own VM by a link.
 * The plugin is deliberately thin. It brings the bots' tools (`preview_*`, their names and words as before), their
 * section of the instructions and the `household-preview` skill. Everything that makes the owner's answer hold is core's
 * owner-request kind, reached through `ctx.ownerRequests.preview` for the caller Household handed the tool: whether the
 * workspace allows previews (its `preview` switch, which core reads itself, so it gates none of these tools and a bot's
 * sideworkers keep them), the card naming the agent, the listener on the owner's address, the dial into the VM, the
 * cookie rules and the 15-minute deadline. Turned off, its tools, section and skill go, what waits for the owner is
 * cancelled and the links open close at once.
 */

/** The workspace switch household.yaml has always had for previews, which Household's registry keeps for this plugin. */
export const PREVIEW_FEATURE: FeatureSpec = {
  name: "preview",
  label: "HTTP previews",
  description: "A bot can show you a web app from its VM by a link, for 15 minutes, once you approve it. Off closes open links.",
  default: false,
};

export function describe(_lib: PluginLib): Described {
  return { features: [PREVIEW_FEATURE] };
}

/** The bots' tools: each carries its call to core's preview kind for the caller Household handed it, never one of its arguments. */
export function previewTools(previews: NonNullable<PluginOwnerRequests["preview"]>, lib: PluginLib): PluginTool[] {
  return [
    {
      name: "preview_open",
      description: "Request owner approval for an HTTP/WebSocket preview of a port in your own VM, for up to 15 minutes. Returns pending; Household sends the result internally. Does not extend an existing preview. See skill household-preview.",
      inputSchema: { type: "object", properties: { port: { type: "integer", minimum: 1, maximum: 65535 }, title: { type: "string" }, reason: { type: "string" } }, required: ["port", "title", "reason"], additionalProperties: false },
      call: async (caller, args) => JSON.stringify(previews.open(caller, { port: args.port, title: args.title, reason: args.reason })),
    },
    {
      name: "preview_list",
      description: "List your pending and active HTTP previews, URLs and deadlines.",
      inputSchema: { type: "object", additionalProperties: false },
      call: async (caller) => JSON.stringify(previews.list(caller)),
    },
    {
      name: "preview_close",
      description: "Close your preview (including active connections), or cancel its pending approval. The app keeps running.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
      call: async (caller, args) => {
        if (typeof args.id !== "string") throw lib.userError("id is required");
        await previews.close(caller, args.id);
        return JSON.stringify({ status: "closed" });
      },
    },
  ];
}

export function activate(ctx: PluginContext): Contributions {
  const previews = ctx.ownerRequests?.preview;
  if (!previews) throw ctx.lib.userError("this Household gives it no previews to ask the owner for");
  return {
    tools: { tools: () => previewTools(previews, ctx.lib) },
    prompt: { ...PREVIEW_PROMPT },
  };
}
