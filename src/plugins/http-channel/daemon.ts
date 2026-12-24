import type { Contributions, Described, PluginContext, PluginLib } from "../../plugin-api/index.ts";
import { httpMessenger } from "./messenger.ts";
import { endpointFields, http, httpChannelsFeature, httpEndpoint, httpTokenCheck } from "./kind.ts";

/*
 * The HTTP channel (beta), a bundled plugin (p3-design.md §5): a bot answers HTTP requests. `describe` says what it is
 * (its platform `http`, its kind `http-endpoint` with its fields' schema and its token's check, and the workspace switch
 * `httpChannels` it keeps from before it was a plugin); `activate` gives its messenger, which listens through
 * `ctx.net.listen` (never on one of Household's own ports) and whose servers and waiting requests are the activation's
 * own: turned off, every request still waiting is answered at once and its ports close.
 */

export function describe(lib: PluginLib): Described {
  return {
    messenger: { platforms: [http], kinds: [{ spec: httpEndpoint, schema: endpointFields(lib), checks: { token: httpTokenCheck(lib) } }] },
    features: [httpChannelsFeature],
  };
}

export function activate(ctx: PluginContext): Contributions {
  const listen = ctx.net?.listen;
  if (!listen) throw ctx.lib.userError("it has no grant to listen");
  const messenger = httpMessenger({
    listen,
    timers: ctx.timers,
    log: ctx.log,
    userError: (message) => ctx.lib.userError(message),
    queuedUnavailable: ctx.lib.QUEUED_UNAVAILABLE,
  });
  // Turned off (or Household stops): what waits is answered before the host closes the servers (it lets requests under
  // way finish), and the refusals not said yet are logged (the log is the one thing of ctx still open then).
  ctx.signal.addEventListener("abort", () => { try { messenger.closeAll(); } catch { /* nothing more to let go of */ } }, { once: true });
  return { messenger: { reconcile: (wanted, reserved) => messenger.reconcile(wanted as Parameters<typeof messenger.reconcile>[0], reserved) } };
}
