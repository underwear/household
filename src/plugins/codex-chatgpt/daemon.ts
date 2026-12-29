import type { Contributions, Described, PluginContext } from "../../plugin-api/index.ts";
import { CODEX_CHATGPT } from "./facts.ts";
import { ChatgptDeviceFlow } from "./flow.ts";
import { ChatgptKeeper } from "./keeper.ts";

/*
 * Household's ChatGPT sign-ins as a bundled plugin (p68-design.md §5, P6.9): one key-target source, `codex-chatgpt`,
 * whose sign-ins core stores (`ctx.signins`, by the facts Household's registry ships: facts.ts). Its device flow makes a
 * sign-in in a throwaway VM of Codex's image (flow.ts); its keeper publishes each key's token and renews it there before
 * it runs out (keeper.ts). Turned off, its keys get no token; core keeps their files whatever its state.
 */

/** Its one source, as core knows it without activating it. */
export function describe(): Described {
  return { credentialSources: [{ id: CODEX_CHATGPT.id, label: "ChatGPT sign-in", target: "key", connect: [] }] };
}

export function activate(ctx: PluginContext): Contributions {
  const flow = new ChatgptDeviceFlow(ctx, CODEX_CHATGPT.id);
  const keeper = new ChatgptKeeper({ ctx, source: CODEX_CHATGPT.id });
  ctx.signal.addEventListener("abort", () => { keeper.stopAll(); flow.closeAll(); }, { once: true });
  return {
    credentialSources: [{
      id: CODEX_CHATGPT.id,
      flows: {},
      // Its keys are Household-wide, not a workspace's accounts.
      accounts: () => [],
      keep: (generation, refs, out) => keeper.keep(generation, refs, out),
      device: flow,
    }],
  };
}
