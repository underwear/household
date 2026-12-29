import type { Contributions, Described, PluginContext } from "../../plugin-api/index.ts";
import { CLAUDE_SIGNIN } from "./facts.ts";
import { ClaudeSigninFlow } from "./flow.ts";
import { ClaudeKeeper } from "./keeper.ts";

/*
 * Household's Claude sign-ins as a bundled plugin (p68-design.md §2): one key-target source, `claude-signin`, whose
 * sign-ins core stores (`ctx.signins`, by the facts Household's registry ships: facts.ts). Its code flow makes a sign-in
 * in a throwaway VM of Claude Code's image (flow.ts); its keeper publishes each key's token and renews it there before
 * it runs out (keeper.ts). Turned off, its keys get no token; core keeps their files whatever its state.
 */

/** Its one source, as core knows it without activating it. */
export function describe(): Described {
  return { credentialSources: [{ id: CLAUDE_SIGNIN.id, label: "Claude sign-in", target: "key", connect: [] }] };
}

export function activate(ctx: PluginContext): Contributions {
  const flow = new ClaudeSigninFlow(ctx, CLAUDE_SIGNIN.id);
  const keeper = new ClaudeKeeper({ ctx, source: CLAUDE_SIGNIN.id });
  ctx.signal.addEventListener("abort", () => { keeper.stopAll(); flow.closeAll(); }, { once: true });
  return {
    credentialSources: [{
      id: CLAUDE_SIGNIN.id,
      flows: {},
      // Its keys are Household-wide, not a workspace's accounts.
      accounts: () => [],
      keep: (generation, refs, out) => keeper.keep(generation, refs, out),
      signin: flow,
    }],
  };
}
