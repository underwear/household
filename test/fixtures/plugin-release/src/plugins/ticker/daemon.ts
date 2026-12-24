import type { PluginContext } from "../../../../../../src/plugin-api/index.ts";

/** Rejects after a turn of the event loop: an error nothing handles, whose stack names this file. */
async function strayFromTicker(): Promise<void> {
  await Promise.resolve();
  throw new Error("stray from the ticker");
}

export function activate(ctx: PluginContext): undefined {
  ctx.timers.timeout(() => { void strayFromTicker(); }, 50);
  return undefined;
}
