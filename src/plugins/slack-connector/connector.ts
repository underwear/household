import type { ApprovalBlob, ApprovalContext, ConnectionView, ConnectorContribution, NewConnection, OperationCall, PluginContext } from "../../plugin-api/index.ts";
import { createHash, randomUUID } from "node:crypto";
import { slackOAuth, slackRead, SlackReadError, SLACK_REFUSALS, slackSend, type SlackFetch, type SlackWire } from "./client.ts";
import { slackDownload, slackUpload, SLACK_FILE_MAX_BYTES, type SlackUploadWire } from "./files.ts";
import { slackHasScope, slackOperations, slackUploadParams, SLACK_READ_SCOPES, SLACK_WRITE_SCOPES } from "./operations.ts";
import { connectionList, MARK, type Connection } from "./store.ts";

/*
 * The Slack connector's kind as `activate` gives it (p4-design.md §3.1): its connections (its list, as Household always
 * kept it), its two ways to connect (a sign-in through Household's Slack app whose address the owner pastes back, and a
 * user token of the owner's own app), its reads, and its changes: what an approval holds (an upload's file read once),
 * and the request Household built and pinned, sent as it is with its declared follow-ups only (an upload's bytes to the
 * URL Slack gives, then its completion). Household frames all of it: the flows' state and PKCE, the pasted address
 * checked before only its code reaches here, the bots and the access, the owner's cards, budgets. Every request goes
 * through `ctx.net.fetch`, to Slack's declared hosts only; tokens stay in its list and are redacted from every log line
 * (`ctx.secrets.mark`).
 */

/** Household's Slack app, unless the daemon's environment names another (a source build's own; legacy-granted). */
export const slackClientId = (env: Readonly<Record<string, string | undefined>> = {}) => env.HOUSEHOLD_SLACK_CLIENT_ID ?? "12549799067478.12553676041489";
/** What Slack answers when a connection's token no longer works: it needs connecting again. */
const RECONNECT = ["invalid_grant", "invalid_refresh_token", "invalid_auth", "token_revoked", "token_expired", "account_inactive", "not_authed"];
/**
 * The one service of a Slack connection (`ConnectionView.services`): every operation is its, and it is writable only
 * when the token can change anything (`writable`), so Household refuses a change through a read-only token itself, at a
 * call and at an approval's claim, and the admin says such an account can change nothing.
 */
export const SERVICE = "conversations";
/** What a rotated token's lifetime is taken as when Slack's answer gives none (or none of its shape): an hour. */
const ROTATED_LIFETIME_S = 3600;
/** Every scope a connection's token may have: the documented ones (and `identify`, which every sign-in carries). */
const ALLOWED_SCOPES: readonly string[] = [...SLACK_READ_SCOPES, ...SLACK_WRITE_SCOPES, "identify"];
/** Whether a token's scopes let it change anything: what writing needs besides the owner's access. */
const writable = (scopes: readonly string[]) => SLACK_WRITE_SCOPES.some((scope) => scopes.includes(scope));
/** A connection's account as its owner knows it, and its stable identity (the Slack workspace and user its token is). */
const accountOf = (c: Pick<Connection, "team" | "user">) => `${c.team} · ${c.user}`;
const accountIdOf = (c: Pick<Connection, "teamId" | "userId">) => `${c.teamId}:${c.userId}`;
/**
 * Whether Slack refused a request without carrying it out: an error it names (`SLACK_REFUSALS`), its rate limit, or an
 * HTTP 4xx. Anything else (a 5xx, an answer cut off or unreadable, an error it does not name) may have happened.
 */
const refused = (error: unknown) => error instanceof SlackReadError && (SLACK_REFUSALS.includes(error.reason) || /^http_4\d\d$/.test(error.reason));

/** `promise`, or `signal`'s abort first: a call that ends stops waiting for a refresh it shares (the refresh goes on). */
function until<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    promise.then((value) => { signal.removeEventListener("abort", stop); resolve(value); }, (error: unknown) => { signal.removeEventListener("abort", stop); reject(error); });
  });
}

export function slackConnector(ctx: PluginContext): ConnectorContribution {
  const { lib, net, kv } = ctx;
  if (!net?.fetch || !kv) throw lib.userError("it has no grant to reach Slack or to keep its accounts");
  const netFetch = net.fetch;
  const fetcher: SlackFetch = (url, init) => netFetch(url, init);
  const clientId = slackClientId(ctx.hostEnv ?? {});
  const operations = slackOperations(lib);
  const list = connectionList(kv);
  const refreshes = new Map<string, Promise<string>>();
  /** Errors whose words are meant to be read (`lib.userError`, `lib.NotDone`, …): Household's, told as they are. */
  const userErrorProto = Object.getPrototypeOf(lib.userError("")) as object;
  const isUserError = (error: unknown): error is Error => error instanceof Error && userErrorProto.isPrototypeOf(error);
  const refuse = (message: string) => lib.userError(message);
  const markTokens = (c: Pick<Connection, "id" | "token" | "refreshToken" | "expiresAt">) => {
    ctx.secrets.mark(`slack/${c.id}/access`, c.token, c.expiresAt);
    if (c.refreshToken) ctx.secrets.mark(`slack/${c.id}/refresh`, c.refreshToken);
  };
  /** A connection gone: its tokens' slots let go (redacted an hour more, then dropped). */
  const releaseTokens = (id: string) => { ctx.secrets.release(`slack/${id}/access`); ctx.secrets.release(`slack/${id}/refresh`); };
  // Every token it keeps is redacted from every log line from the start (a list it can't read now fails its calls later).
  try { for (const c of list.read()) markTokens(c); } catch { /* its calls say so */ }

  /** Slack's answers when a connection is made: auth.test's (whose token it is) and the sign-in's (the user's token). */
  const z = lib.z;
  const identitySchema = z.object({ team_id: z.string().optional(), user_id: z.string().optional(), bot_id: z.string().nullish(), team: z.string().optional(), user: z.string().optional() });
  type Identity = { team_id?: string; user_id?: string; bot_id?: string | null; team?: string; user?: string };
  const signinSchema = z.object({
    team: z.object({ id: z.string().optional() }).nullish(),
    authed_user: z.object({ id: z.string().optional(), access_token: z.string().optional(), token_type: z.string().optional(), refresh_token: z.string().nullish(), expires_in: z.unknown().optional() }).nullish(),
  });
  /** One of those answers, parsed: an answer of another shape fails the connection plainly. */
  const answer = <T>(schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } }, data: unknown): T => {
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw refuse("Slack connection failed: Slack's answer was not in the expected form; try again");
    return parsed.data;
  };
  const expiry = (seconds: unknown) => {
    if (seconds === undefined) return undefined;
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) throw refuse("Invalid Slack token lifetime");
    return Date.now() + seconds * 1000;
  };

  /** Connection `id` of `house`, still signed in to `accountId` (the account the call or the approval is for). */
  const connectionFor = (house: string, id: string, accountId: string): Connection => {
    const c = list.read().find((each) => each.house === house && each.id === id);
    if (!c) throw refuse("This Slack connection is gone");
    if (accountIdOf(c) !== accountId) throw refuse("This Slack connection is signed in to another account now");
    if (c.needsReconnect) throw refuse("Reconnect Slack in this workspace's Connectors page");
    return c;
  };
  /** A connection whose token Slack no longer takes: marked so (the owner connects it again). */
  const needsReconnect = (house: string, id: string) => {
    const items = list.read(), current = items.find((each) => each.house === house && each.id === id);
    if (current && !current.needsReconnect) { current.needsReconnect = true; list.write(items); }
  };

  /**
   * `c`'s token, refreshed when a rotating one is about to expire: one refresh per connection at a time (shared), its new
   * tokens written in one go before they are used, on the plugin's own signal (never a call's: a call may end first, and
   * the rotated tokens must be kept all the same). A call that ends stops waiting (`signal`); the refresh goes on.
   */
  const access = (c: Connection, signal?: AbortSignal): Promise<string> => {
    if (!c.expiresAt || c.expiresAt > Date.now() + 60_000) return Promise.resolve(c.token);
    if (!c.refreshToken || !c.clientId) return Promise.reject(new SlackReadError("token_expired"));
    let running = refreshes.get(c.id);
    if (!running) {
      const { id, house, refreshToken, clientId: client } = c;
      running = (async () => {
        try {
          const { data } = await slackOAuth(fetcher, { client_id: client, grant_type: "refresh_token", refresh_token: refreshToken }, ctx.signal);
          if (typeof data.access_token !== "string" || typeof data.refresh_token !== "string" || data.token_type !== "user") throw new SlackReadError("invalid_refresh_token");
          ctx.secrets.mark(`slack/${id}/access`, data.access_token);
          ctx.secrets.mark(`slack/${id}/refresh`, data.refresh_token);
          const items = list.read(), current = items.find((each) => each.id === id);
          if (!current) throw refuse("Slack connection was removed");
          // Slack rotated the pair already: kept whatever else its answer says. A lifetime it leaves out, or gives in
          // another shape, is taken as an hour's, so the token is refreshed again soon rather than lost.
          const lifetime = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0 ? data.expires_in : ROTATED_LIFETIME_S;
          current.token = data.access_token; current.refreshToken = data.refresh_token; current.expiresAt = Date.now() + lifetime * 1000;
          list.write(items);
          markTokens(current);
          return current.token;
        } catch (error) {
          if (error instanceof SlackReadError && RECONNECT.includes(error.reason)) needsReconnect(house, id);
          throw error;
        } finally { refreshes.delete(id); }
      })();
      refreshes.set(c.id, running);
      // Its failure is told to whoever waits for it; none waiting (each call ended first) leaves nothing unhandled.
      running.catch(() => {});
    }
    return until(running, signal);
  };

  /** A failure in words a bot may read (never Slack's own): a refusal Slack names by its name, else a fixed line. */
  const wordsOf = (error: unknown, house: string, id: string, otherwise: string): Error => {
    if (error instanceof SlackReadError && RECONNECT.includes(error.reason)) needsReconnect(house, id);
    if (isUserError(error)) return error;
    if (error instanceof SlackReadError) return refuse(error.message);
    return refuse(otherwise);
  };

  /**
   * A connection made (a sign-in's token, or one pasted), its token's identity and scopes checked: a user's, with only
   * the documented scopes. It replaces a connection of the same Slack user in the workspace (Household cancels what
   * waited on that one, and binds the new one from the flow's own choice).
   */
  const save = (id: string, house: string, token: string, identity: Identity, scopes: string[], signal: AbortSignal, rotation: Pick<Connection, "refreshToken" | "expiresAt" | "clientId"> = {}): NewConnection => {
    const teamId = identity.team_id ?? "", userId = identity.user_id ?? "";
    if (!/^T[A-Z0-9]+$/.test(teamId) || !/^[UW][A-Z0-9]+$/.test(userId) || identity.bot_id) throw refuse("Use a user token, not a Slack bot token");
    if (!scopes.length || scopes.some((scope) => !ALLOWED_SCOPES.includes(scope))) throw refuse("Use a dedicated token with only the documented Slack connector scopes");
    // Ended meanwhile (cancelled, its workspace removed, the plugin turned off): nothing is kept of it.
    signal.throwIfAborted();
    const items = list.read();
    const old = items.find((each) => each.house === house && each.teamId === teamId && each.userId === userId);
    const c: Connection = {
      id, house, token, writePolicy: "disabled", allowWrite: false, teamId, team: identity.team ?? teamId, userId, user: identity.user ?? userId, scopes,
      pets: [MARK], connectedAt: new Date().toISOString(), needsReconnect: false,
      ...(rotation.refreshToken !== undefined ? { refreshToken: rotation.refreshToken } : {}), ...(rotation.expiresAt !== undefined ? { expiresAt: rotation.expiresAt } : {}), ...(rotation.clientId !== undefined ? { clientId: rotation.clientId } : {}),
    };
    markTokens(c);
    list.write([...items.filter((each) => each !== old), c]);
    if (old) releaseTokens(old.id);
    return { connection: c.id, account: accountOf(c), accountId: accountIdOf(c) };
  };

  /** Whose a token is (auth.test, with its scopes), its answer checked. */
  const identify = async (token: string, signal: AbortSignal) => {
    const { data, scopes } = await slackRead(fetcher, token, "auth.test", {}, signal);
    return { identity: answer<Identity>(identitySchema, data), scopes };
  };

  /** The connection a change of `operation` goes through, and why it may not (the token's scopes): before anything is asked. */
  const writeCheck = (call: OperationCall, operation: string, params: unknown) => {
    const c = list.read().find((each) => each.house === call.caller.house && each.id === call.connection);
    if (!c) throw refuse("This Slack connection is gone");
    const spec = operations.SLACK_OPERATIONS[operation];
    if (!spec || !writable(c.scopes) || !slackHasScope(spec, c.scopes)) throw refuse("Slack token lacks the required scope; reconnect with the requested permissions");
    if (operation === "conversations.open" && !c.scopes.includes(String((params as { users?: unknown }).users).includes(",") ? "mpim:write" : "im:write")) throw refuse("Slack token lacks the required scope for this DM type");
  };

  return {
    kind: "slack",
    connections: (house): ConnectionView[] => list.read().filter((c) => c.house === house).map((c) => ({
      // One service, its conversations: changeable only when the token has a scope that changes anything (a sign-in with
      // Read only asks for none), whatever access the owner chose. Household refuses a change through one that isn't.
      id: c.id, account: accountOf(c), accountId: accountIdOf(c), services: [SERVICE], writable: writable(c.scopes) ? [SERVICE] : [], ...(c.needsReconnect ? { needsReconnect: true } : {}),
    })),
    flows: {
      // Signed in through Household's Slack app: Slack sends the owner to Household's page, which shows the address to
      // paste back (no server of Household's sees the code; it is useless without the verifier this host kept).
      paste: {
        authorize: ({ access: chosen, state, challenge, redirectUri }) => {
          const url = new URL("https://slack.com/oauth/v2/authorize");
          url.search = new URLSearchParams({ client_id: clientId, scope: "", user_scope: [...SLACK_READ_SCOPES, ...(chosen !== "disabled" ? SLACK_WRITE_SCOPES : [])].join(","), redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: "S256" }).toString();
          return url;
        },
        exchange: async ({ house, code, verifier, redirectUri, signal }): Promise<NewConnection> => {
          const id = randomUUID();
          let kept = false;
          try {
            const { data: signin } = await slackOAuth(fetcher, { client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri }, signal);
            const data = answer(signinSchema, signin), user = data.authed_user;
            if (!user || !user.access_token || user.token_type !== "user") throw refuse("Slack did not grant user access");
            markTokens({ id, token: user.access_token, ...(user.refresh_token ? { refreshToken: user.refresh_token } : {}) });
            const expiresAt = expiry(user.expires_in);
            const { identity, scopes } = await identify(user.access_token, signal);
            if (identity.user_id !== user.id || identity.team_id !== data.team?.id || identity.bot_id) throw refuse("Slack authorization identity mismatch");
            const made = save(id, house, user.access_token, identity, scopes, signal, { ...(user.refresh_token ? { refreshToken: user.refresh_token } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}), clientId });
            kept = true;
            return made;
          } catch (error) {
            if (isUserError(error)) throw error;
            throw refuse("Slack sign-in failed; retry from Connectors");
          } finally { if (!kept) releaseTokens(id); }
        },
      },
      // A user token of the owner's own Slack app (it doesn't rotate): checked as a sign-in's is.
      form: {
        submit: async ({ house, fields, signal }): Promise<NewConnection> => {
          const token = typeof fields.token === "string" ? fields.token.trim() : "";
          if (!/^xoxp-[A-Za-z0-9-]+$/.test(token) || token.length > 4096) throw refuse("Enter a Slack User OAuth Token (xoxp-)");
          const id = randomUUID();
          // Redacted under its connection's slot from now on, as a sign-in's token is (Household's mark of the form's
          // field lasts only as long as the flow).
          markTokens({ id, token });
          let kept = false;
          try {
            const { identity, scopes } = await identify(token, signal);
            const made = save(id, house, token, identity, scopes, signal);
            kept = true;
            return made;
          } catch (error) {
            if (isUserError(error)) throw error;
            throw refuse(error instanceof SlackReadError ? error.message : "Slack connection failed; check the user token and try again");
          } finally { if (!kept) releaseTokens(id); }
        },
      },
    },
    // Revoked at Slack too, so the token is dead everywhere; best effort: offline, it is gone from here all the same.
    disconnect: async (house, id) => {
      const items = list.read(), gone = items.find((c) => c.house === house && c.id === id);
      list.write(items.filter((c) => c !== gone));
      if (!gone) return;
      // Its slots let go now: still redacted for an hour, past the revoke under way.
      releaseTokens(id);
      void slackRead(fetcher, gone.token, "auth.revoke").catch(() => {});
    },
    // A removed workspace's connection: its tokens dropped here, nothing asked of Slack.
    forget: async (house, id) => { list.write(list.read().filter((c) => c.house !== house || c.id !== id)); releaseTokens(id); },
    read: async (call, operation, params) => {
      const { spec, params: parsed } = operations.slackOperation(operation, params);
      try {
        const c = connectionFor(call.caller.house, call.connection, call.accountId);
        if (!slackHasScope(spec, c.scopes)) throw refuse("Slack token lacks the required scope; reconnect with the requested permissions");
        const token = await access(c, call.signal);
        call.signal.throwIfAborted();
        if (operation === "files.download") {
          const downloaded = await slackDownload(fetcher, token, String(parsed.file), call.signal);
          call.signal.throwIfAborted();
          let path: string;
          try { path = await call.files!.save(downloaded.filename, downloaded.bytes); } catch { throw refuse("The file was downloaded but could not be saved into your inbox; retry shortly"); }
          return { ok: true, file: parsed.file, path, filename: path.slice(path.lastIndexOf("/") + 1), contentType: downloaded.contentType, size: downloaded.bytes.length };
        }
        return (await slackRead(fetcher, token, operation, parsed, call.signal)).data;
      } catch (error) { throw wordsOf(error, call.caller.house, call.connection, "Slack request failed or was cancelled; retry shortly"); }
    },
    write: {
      // Only what the connection's token can do is put to anyone (the owner's access is Household's to check).
      validate: (call, operation, params) => writeCheck(call, operation, params),
      prepare: async (call, operation, params) => {
        if (operation !== "files.upload") return { content: params, blobs: [], review: params as Record<string, unknown> };
        // An upload's file, read once from the bot's outbox: the owner approves, and Slack receives, exactly these bytes.
        const p = params as { path: string };
        let bytes: Uint8Array;
        try { bytes = Uint8Array.from(await call.files!.read(p.path, SLACK_FILE_MAX_BYTES)); } catch { throw refuse("Could not snapshot the outbox file; nothing was uploaded"); }
        if (!bytes.length || bytes.length > SLACK_FILE_MAX_BYTES) throw refuse("Slack upload must be between 1 byte and 50 MiB");
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const blob: ApprovalBlob = { name: slackUploadParams(params as Record<string, unknown>).filename, type: "application/octet-stream", size: bytes.length, sha256, bytes };
        return { content: params, blobs: [blob], review: { ...(params as Record<string, unknown>), file: { size: bytes.length, sha256 } } };
      },
      execute: (context, _content, blobs, built, signal) => executeBuilt(context, blobs, built as SlackWire | SlackUploadWire, signal),
    },
  };

  /**
   * A change carried out: `request` (Household built it from the approved content and pinned it) sent as it is, with the
   * token fetched now; an upload's declared follow-ups only: its bytes to the URL Slack gives, then its completion.
   * Nothing sent yet (the token, the account, the scopes), or a refusal Slack makes without carrying it out: `NotDone`.
   * An upload not yet completed has shared nothing: `NotDone` too. Anything else once a request went out may have
   * happened: Household says so and never retries.
   */
  async function executeBuilt(context: ApprovalContext, blobs: readonly ApprovalBlob[], request: SlackWire | SlackUploadWire, signal: AbortSignal): Promise<unknown> {
    const id = context.connection ?? "";
    let token: string;
    try {
      const c = connectionFor(context.house, id, context.accountId);
      if (!writable(c.scopes)) throw refuse("Writing is disabled for this Slack connection now");
      token = await access(c, signal);
      // Still the account the owner approved for, after the token fetch (a reconnect meanwhile): else nothing is sent.
      connectionFor(context.house, id, context.accountId);
    } catch (error) {
      if (error instanceof SlackReadError && RECONNECT.includes(error.reason)) needsReconnect(context.house, id);
      const words = isUserError(error) ? error.message.replace(/\.?$/, ".") : "Household could not get Slack's authorization; reconnect Slack if it persists.";
      throw new lib.NotDone(/Nothing was done\.$/.test(words) ? words : `${words} Nothing was done.`);
    }
    /** Whether a request went out; for an upload, whether its completion did (before it, nothing is shared). */
    let sent = false, completing = false;
    // Every request is checked first, synchronously: one whose bot lost its access meanwhile sends nothing.
    const send: SlackFetch = (url, init) => {
      signal.throwIfAborted();
      sent = true;
      if (String(url) === "https://slack.com/api/files.completeUploadExternal") completing = true;
      return fetcher(url, init);
    };
    const upload = "start" in request;
    try {
      if (upload) {
        const blob = blobs[0];
        if (!blob) throw new lib.NotDone("The file to upload is missing. Nothing was uploaded.");
        return (await slackUpload(send, token, request, blob.bytes, signal)).data;
      }
      return (await slackSend(send, token, request, signal)).data;
    } catch (error) {
      if (error instanceof lib.NotDone) throw error;
      if (error instanceof SlackReadError && RECONNECT.includes(error.reason)) needsReconnect(context.house, id);
      const why = error instanceof SlackReadError ? ` (${error.reason})` : "";
      if (!sent) throw new lib.NotDone("Nothing was sent to Slack: its bot lost its access, or the change was stopped. Nothing was done.");
      if (upload && !completing) throw new lib.NotDone(`Slack did not take the file${why}, so it was not shared. Nothing was done.`);
      // A completed upload refused for its sharing may have left the file in Slack: only its rate limit says nothing happened.
      if (upload ? error instanceof SlackReadError && (error.reason === "ratelimited" || /^http_4\d\d$/.test(error.reason)) : refused(error)) throw new lib.NotDone(`Slack refused the change${why}. Nothing was done.`);
      throw new lib.MayHaveHappened("Slack did not confirm it, so it may have happened: check the conversation before asking again. It will not run again.");
    }
  }
}
