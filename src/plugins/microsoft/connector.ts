import type { ApprovalContext, ConnectionView, ConnectorContribution, NewConnection, PluginContext } from "../../plugin-api/index.ts";
import { randomUUID } from "node:crypto";
import { MICROSOFT_AUTHORITY, microsoftClient, microsoftJson, MicrosoftHttpError, type MicrosoftFetch } from "./client.ts";
import { microsoftOperations, microsoftPage, type MicrosoftWire } from "./operations.ts";
import { connectionList, MARK, type Connection } from "./store.ts";

/*
 * Microsoft To Do's connector kind as `activate` gives it (p4-design.md §3.1): its connections (its list, as Household
 * always kept it), its device sign-in's provider steps (Household frames the flow: it shows the owner the code and the
 * page, polls at its own pace, and binds the bots and the access), its reads, and its changes: the request Household built
 * and pinned, sent as it is. Every request goes through `ctx.net.fetch`, to Microsoft's declared hosts only; tokens and
 * device codes stay here and are redacted from every log line (`ctx.secrets.mark`).
 */

/** The one service a connection shares (its lists, tasks and checklists): what Household's write checks go by. */
export const TASKS = "tasks";
/** The sign-ins under way kept at most (Household keeps at most 20 a kind waiting, for ten minutes). */
const SIGNINS_MAX = 100;
/** Where Microsoft's device sign-in sends the owner: its own pages only. */
const DEVICE_PAGES = ["https://microsoft.com", "https://www.microsoft.com", "https://login.microsoftonline.com", "https://login.microsoft.com"];

/** A device sign-in under way, by the handle Household holds (its device code never leaves the plugin). */
interface SignIn { house: string; deviceCode: string; write: boolean; expires: number; interval: number; nextPoll: number; busy: boolean }

const grantedScopes = (value: unknown) => new Set(typeof value === "string" ? value.split(" ").map(s => s.replace(/^https:\/\/graph.microsoft.com\//i, "").toLowerCase()) : []);
const canRead = (scopes: Set<string>) => scopes.has("tasks.read") || scopes.has("tasks.readwrite");

export function microsoftConnector(ctx: PluginContext): ConnectorContribution {
  const { lib, net, kv } = ctx;
  if (!net?.fetch || !kv) throw lib.userError("it has no grant to reach Microsoft or to keep its accounts");
  const netFetch = net.fetch;
  const fetcher: MicrosoftFetch = (url, init) => netFetch(url, init);
  const client = microsoftClient(ctx.hostEnv ?? {});
  const operations = microsoftOperations(lib);
  const list = connectionList(kv);
  const refreshes = new Map<string, Promise<string>>();
  const signins = new Map<string, SignIn>();
  /** Errors whose words are meant to be read (`lib.userError`, `lib.NotDone`, …): Household's, told as they are. */
  const userErrorProto = Object.getPrototypeOf(lib.userError("")) as object;
  const isUserError = (error: unknown): error is Error => error instanceof Error && userErrorProto.isPrototypeOf(error);
  const refuse = (message: string) => lib.userError(message);
  const markTokens = (c: Connection) => {
    ctx.secrets.mark(`microsoft/${c.id}/access`, c.accessToken, c.expiresAt);
    ctx.secrets.mark(`microsoft/${c.id}/refresh`, c.refreshToken);
  };
  /** A connection gone: its tokens' slots let go (redacted an hour more, then dropped). */
  const releaseTokens = (id: string) => { ctx.secrets.release(`microsoft/${id}/access`); ctx.secrets.release(`microsoft/${id}/refresh`); };
  // Every token it keeps is redacted from every log line from the start (a list it can't read now fails its calls later).
  try { for (const c of list.read()) markTokens(c); } catch { /* its calls say so */ }

  const expiry = (seconds: unknown) => Date.now() + (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000;
  const token = (params: Record<string, string>, signal: AbortSignal) => microsoftJson(fetcher, `${MICROSOFT_AUTHORITY}/token`, { method: "POST", body: new URLSearchParams({ client_id: client.id, ...params }), signal });

  /** A sign-in over: its device code forgotten (and let go of for redaction). */
  const drop = (handle: string) => { if (signins.delete(handle)) ctx.secrets.release(`microsoft/device/${handle}`); };
  const sweep = () => { const now = Date.now(); for (const [handle, s] of signins) if (s.expires <= now) drop(handle); };

  /** Connection `id` of `house`, still signed in to `accountId` (the account the call or the approval is for). */
  const connectionFor = (house: string, id: string, accountId: string): Connection => {
    const c = list.read().find((each) => each.house === house && each.id === id);
    if (!c) throw refuse("This Microsoft To Do connection is gone");
    if (c.subject !== accountId) throw refuse("This Microsoft connection is signed in to another account now, so the change was not made");
    if (c.needsReconnect || c.clientId !== client.id) throw refuse("Reconnect this Microsoft account in the workspace's Connectors page");
    return c;
  };
  /** A connection whose authorization Microsoft no longer takes: marked to be signed in to again. */
  const reconnect = (id: string) => {
    const items = list.read(), c = items.find((each) => each.id === id);
    if (c) { c.needsReconnect = true; list.write(items); }
  };

  /**
   * `c`'s access token, refreshed when it is about to expire: one refresh per connection at a time (shared), its new
   * tokens written in one go before they are used, on the plugin's own signal (never a call's: a call may end first). A
   * refresh that grants less (no task permission, or no changes) is kept as it is: never more than Microsoft granted.
   */
  const access = async (c: Connection): Promise<string> => {
    if (c.expiresAt > Date.now() + 60_000) return c.accessToken;
    const running = refreshes.get(c.id);
    if (running) return running;
    const refresh = (async () => {
      try {
        const tokens = await token({ grant_type: "refresh_token", refresh_token: c.refreshToken }, ctx.signal);
        if (typeof tokens.access_token !== "string") throw new Error("missing token");
        const scopes = grantedScopes(tokens.scope);
        if (tokens.scope !== undefined && !canRead(scopes)) { reconnect(c.id); throw refuse("Microsoft task permission was removed; reconnect this account"); }
        const items = list.read(), current = items.find((i) => i.id === c.id);
        if (!current) throw refuse("Connection was removed or changed");
        current.accessToken = tokens.access_token; current.expiresAt = expiry(tokens.expires_in);
        if (typeof tokens.refresh_token === "string") current.refreshToken = tokens.refresh_token;
        if (tokens.scope !== undefined) current.writable = current.writable && scopes.has("tasks.readwrite");
        markTokens(current);
        list.write(items); return current.accessToken;
      } catch (error) {
        if (isUserError(error)) throw error;
        if (error instanceof MicrosoftHttpError && ["invalid_grant", "interaction_required", "consent_required", "invalid_client", "unauthorized_client"].includes(error.reason ?? "")) { reconnect(c.id); throw refuse("Microsoft authorization expired or was revoked; reconnect this account"); }
        throw refuse("Could not refresh Microsoft authorization; retry or reconnect this account");
      }
    })();
    refreshes.set(c.id, refresh);
    try { return await refresh; } finally { refreshes.delete(c.id); }
  };

  /** A read's failure in words a bot may read (never Microsoft's own). */
  const readError = (error: unknown, connection: string): Error => {
    if (isUserError(error)) return error;
    if (error instanceof MicrosoftHttpError) {
      if (error.status === 401) reconnect(connection);
      if (error.status === 429) return refuse(`Microsoft rate limit; retry after ${error.retryAfter ?? "a few"} seconds`);
      if (error.status === 412) return refuse("This task or list changed; read it again before editing");
      return refuse(`Microsoft returned ${error.status}. Check account permissions and reconnect if needed.`);
    }
    if (error instanceof Error && error.message.startsWith("Microsoft response too large")) return refuse(error.message);
    return refuse("Microsoft request failed or was cancelled; retry with a narrower request");
  };

  return {
    kind: "microsoft",
    connections: (house): ConnectionView[] => list.read().filter((c) => c.house === house).map((c) => ({
      id: c.id, account: c.account, accountId: c.subject, services: [TASKS], writable: c.writable ? [TASKS] : [],
      // Signed in with another OAuth client than this Household's now: it must sign in again.
      ...(c.needsReconnect || c.clientId !== client.id ? { needsReconnect: true } : {}),
    })),
    flows: {
      device: {
        // A code for the owner to enter on Microsoft's page; its device code (what the tokens are asked with) stays here.
        start: async ({ house, access: chosen, signal }) => {
          if (!client.id) throw refuse("Microsoft sign-in isn't set up in this copy of Household: use an official release, or name its OAuth client ID (HOUSEHOLD_MICROSOFT_CLIENT_ID)");
          sweep();
          if (signins.size >= SIGNINS_MAX) throw refuse("Too many Microsoft sign-ins under way; finish one or try again in a few minutes");
          const write = chosen !== "disabled";
          const failed = () => refuse("Could not start Microsoft sign-in; check the app registration and Allow public client flows");
          let data: Record<string, unknown>;
          try { data = await microsoftJson(fetcher, `${MICROSOFT_AUTHORITY}/devicecode`, { method: "POST", body: new URLSearchParams({ client_id: client.id, scope: `offline_access User.Read ${write ? "Tasks.ReadWrite" : "Tasks.Read"}` }), signal }); }
          catch { throw failed(); }
          const uri = typeof data.verification_uri === "string" ? URL.parse(data.verification_uri) : null;
          if (!uri || !DEVICE_PAGES.includes(uri.origin) || uri.username || uri.password || uri.hash || typeof data.device_code !== "string" || !data.device_code || typeof data.user_code !== "string" || !/^[A-Za-z0-9-]{4,32}$/.test(data.user_code) || typeof data.expires_in !== "number" || data.expires_in <= 0) throw failed();
          signal.throwIfAborted();
          const handle = randomUUID();
          const expiresInS = Math.min(data.expires_in, 900);
          const interval = typeof data.interval === "number" && Number.isFinite(data.interval) ? Math.max(5, Math.min(60, data.interval)) : 5;
          ctx.secrets.mark(`microsoft/device/${handle}`, data.device_code, Date.now() + expiresInS * 1000);
          signins.set(handle, { house, deviceCode: data.device_code, write, expires: Date.now() + expiresInS * 1000, interval, nextPoll: 0, busy: false });
          // Ended by Household (cancelled, expired, its workspace gone, the plugin turned off): forgotten at once.
          signal.addEventListener("abort", () => drop(handle), { once: true });
          return { userCode: data.user_code, verificationUri: uri.toString(), intervalS: interval, expiresInS, handle };
        },
        /**
         * Whether the code was entered: the tokens asked for with the device code, at Microsoft's pace (it may ask for a
         * slower one, or say when to come back), then the account they are for; kept as a new connection, replacing this
         * workspace's connection to the same account (Household cancels what waited on that one, and binds the new one).
         */
        poll: async (handle, signal): Promise<"pending" | NewConnection> => {
          const s = signins.get(handle);
          if (!s) throw refuse("This Microsoft sign-in ended; start again");
          if (s.expires <= Date.now()) { drop(handle); throw refuse("Microsoft sign-in expired; start again"); }
          if (s.busy || Date.now() < s.nextPoll) return "pending";
          s.busy = true; s.nextPoll = Date.now() + s.interval * 1000;
          const id = randomUUID();
          let kept = false;
          try {
            const tokens = await token({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: s.deviceCode }, signal);
            if (typeof tokens.access_token !== "string" || typeof tokens.refresh_token !== "string") throw new Error("missing tokens");
            ctx.secrets.mark(`microsoft/${id}/access`, tokens.access_token);
            ctx.secrets.mark(`microsoft/${id}/refresh`, tokens.refresh_token);
            const scopes = grantedScopes(tokens.scope);
            if (!canRead(scopes)) throw new Error("missing task permission");
            const identity = await microsoftJson(fetcher, "https://graph.microsoft.com/v1.0/me?$select=id,displayName,mail,userPrincipalName", { headers: { authorization: `Bearer ${tokens.access_token}` }, signal });
            if (typeof identity.id !== "string" || !identity.id) throw new Error("missing identity");
            // Ended meanwhile (cancelled, its workspace removed, the plugin turned off): nothing is kept of it.
            signal.throwIfAborted();
            if (signins.get(handle) !== s) throw new Error("cancelled");
            const items = list.read();
            const old = items.find((c) => c.house === s.house && c.subject === identity.id);
            const account = [identity.mail, identity.userPrincipalName, identity.displayName].find((v) => typeof v === "string" && v.length) ?? identity.id;
            const c: Connection = { id, house: s.house, subject: identity.id, clientId: client.id, account, displayName: typeof identity.displayName === "string" ? identity.displayName : account, writable: s.write && scopes.has("tasks.readwrite"), pets: [MARK], writePolicy: "disabled", connectedAt: new Date().toISOString(), needsReconnect: false, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: expiry(tokens.expires_in) };
            list.write([...items.filter((i) => i !== old), c]);
            kept = true;
            markTokens(c);
            if (old) releaseTokens(old.id);
            drop(handle);
            return { connection: id, account, accountId: identity.id };
          } catch (error) {
            // Not entered yet, or Microsoft asks to come back later: asked again at its pace, never sooner.
            if (error instanceof MicrosoftHttpError && signins.get(handle) === s && !signal.aborted && (error.reason === "authorization_pending" || error.reason === "slow_down" || error.status === 429 || error.status >= 500)) {
              if (error.reason === "slow_down") s.interval = Math.min(60, s.interval + 5);
              s.nextPoll = Date.now() + Math.max(s.interval, Math.min(900, Number(error.retryAfter) || 0)) * 1000;
              return "pending";
            }
            drop(handle);
            if (isUserError(error)) throw error;
            // Never Microsoft's own words.
            throw refuse("Microsoft sign-in failed, expired or was declined. Start again; work accounts may need administrator approval or may block device-code sign-in");
          } finally {
            s.busy = false;
            if (!kept) releaseTokens(id);
          }
        },
      },
    },
    // Local removal: Microsoft's account-wide consent for the app is the owner's to revoke there.
    disconnect: async (house, id) => { list.write(list.read().filter((c) => c.house !== house || c.id !== id)); releaseTokens(id); },
    forget: async (house, id) => { list.write(list.read().filter((c) => c.house !== house || c.id !== id)); releaseTokens(id); },
    read: async (call, operation, params) => {
      const { url, init, spec } = operations.microsoftRequest(operation, params);
      // A change never goes out as a read, whatever asked: only through its approval (Household's write path).
      if (spec.write) throw refuse(`${operation} is a change: it goes through its approval, never as a read. Nothing was done.`);
      try {
        const bearer = await access(connectionFor(call.caller.house, call.connection, call.accountId));
        call.signal.throwIfAborted();
        const data = await microsoftJson(fetcher, url, { method: init.method, headers: { ...init.headers, authorization: `Bearer ${bearer}` }, signal: call.signal });
        return microsoftPage(data, url);
      } catch (error) { throw readError(error, call.connection); }
    },
    write: {
      execute: (context, _content, _blobs, built, signal) => executeBuilt(context, built as MicrosoftWire, signal),
    },
  };

  /**
   * A change carried out: `request` (Household built it from the approved content and pinned it) sent as it is, with the
   * token fetched now, and nothing else. Nothing sent yet (the token, the account, a stop), or a refusal Microsoft
   * guarantees had no effect: `NotDone`. Anything else after the request went out may have happened: Household says so
   * and never retries.
   */
  async function executeBuilt(context: ApprovalContext, request: MicrosoftWire, signal: AbortSignal): Promise<unknown> {
    const id = context.connection ?? "";
    let bearer: string;
    try {
      bearer = await access(connectionFor(context.house, id, context.accountId));
      // Still the account the owner approved for, after the token fetch (a reconnect meanwhile), and still granted changes
      // (a refresh may grant less): else nothing is sent.
      if (!connectionFor(context.house, id, context.accountId).writable) throw refuse("Microsoft no longer grants changes to this account; reconnect it allowing changes");
    } catch (error) {
      throw new lib.NotDone(`${isUserError(error) ? error.message.replace(/\.?$/, ".") : "Household could not get Microsoft's authorization."} Nothing was done.`);
    }
    // Stopped or revoked meanwhile: nothing was sent.
    if (signal.aborted) throw new lib.NotDone("Nothing was sent to Microsoft: its bot lost its access, or the change was stopped. Nothing was done.");
    try {
      return await microsoftJson(fetcher, request.url, { method: request.method, headers: { ...request.headers, authorization: `Bearer ${bearer}` }, ...(request.body !== undefined ? { body: request.body } : {}), signal });
    } catch (error) {
      if (error instanceof MicrosoftHttpError) {
        if (error.status === 401) reconnect(id);
        if (error.status === 429) throw new lib.NotDone(`Microsoft rate limit: nothing was done. Ask again after ${error.retryAfter ?? "a few"} seconds.`);
        if (error.status === 412) throw new lib.NotDone("This task or list changed since: nothing was done. Read it again before editing.");
        if (error.status < 500) throw new lib.NotDone(`Microsoft refused the change (${error.status}): nothing was done. Check account permissions and reconnect if needed.`);
      }
      throw refuse("Microsoft request failed or was cancelled. The change may have happened; inspect the task or list before retrying");
    }
  }
}
