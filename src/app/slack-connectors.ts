import { callersLost, chosenIncarnations, mayUse, mayUseConnectors, ownerBindings, stillChosen, workspacePets } from "../core/connector-bindings";
import { connectorWritePolicy, connectorWritePolicySchema, type ConnectorWritePolicy } from "../core/connector-write-policy";
import { CONNECTOR_MARK, guardedConnectorList } from "../core/connector-lists";
import { ConnectorBindings } from "./connector-host";
import type { ConnectorWrites, DurableWrite } from "./connector-writes";
import { MayHaveHappened, NotDone, type ApprovalBlob, type ApprovalContext, type ApprovalExecutor, type ApprovalOperationDescriptor } from "../core/approval-records";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { slackConnectSchema, SLACK_READ_SCOPES, SLACK_WRITE_SCOPES, type SlackConnectionView, SLACK_FAIL_CLOSED, slackWritable } from "../core/slack-connectors";
import type { House } from "../core/household";
import { HouseholdError } from "../core/errors";
import type { PetIdentity } from "../infra/agent-api";
import type { KeyValueStore } from "../infra/sqlite-store";
import { slackRead, slackSend, slackWrite, slackOAuth, SlackReadError, SLACK_REFUSALS, type SlackFetch, type SlackWire } from "../infra/slack/client";
import { slackCatalog, slackOperation, slackHasScope, slackApprovalPreview, slackUploadParams, SLACK_APPROVAL_OPERATIONS } from "../infra/slack/operations";
import { slackDownload, slackUpload, slackUploadRequest, SLACK_FILE_MAX_BYTES, type SlackUploadWire } from "../infra/slack/files";
import { TokenBucket } from "./token-bucket";
import type { CallerGate } from "./revocations";

export interface SlackConnectorFiles {
  read(caller: PetIdentity, path: string, maxBytes: number): Promise<Uint8Array>;
  save(caller: PetIdentity, name: string, bytes: Uint8Array): Promise<string>;
}

export const SLACK_REDIRECT = "https://agents-household.dev/slack/callback/";
const KEY = "house.connectors.slack.v1";
interface Connection extends SlackConnectionView { house: string; token: string; refreshToken?: string; expiresAt?: number; clientId?: string }
/** A connection being made: the bots chosen, each as it was then (`chosenIncarnations`), and the connection it reconnects, if any. */
interface Grant { house: string; pets: string[]; chosen: ReadonlyMap<string, string | undefined>; connection?: string }
interface Pending extends Grant { writePolicy: ConnectorWritePolicy; allowWrite: boolean; binding: string; redirect: string; verifier: string; expires: number; consumed?: boolean }
const nonce = () => randomBytes(32).toString("base64url");
/** What Slack answers when a connection's token no longer works: it needs connecting again. */
const RECONNECT = ["invalid_grant", "invalid_refresh_token", "invalid_auth", "token_revoked", "token_expired", "account_inactive", "not_authed"];
/** An approved change's account: the Slack workspace and user its token is (`accountId`), checked again before it runs. */
const accountOf = (c: Pick<SlackConnectionView, "teamId" | "userId">) => `${c.teamId}:${c.userId}`;
/**
 * Whether Slack refused a request without carrying it out: an error it names (`SLACK_REFUSALS`), its rate limit, or an
 * HTTP 4xx. Anything else (a 5xx, an answer cut off or unreadable, an error it does not name) may have happened.
 */
const refused = (error: unknown) => error instanceof SlackReadError && (SLACK_REFUSALS.includes(error.reason) || /^http_4\d\d$/.test(error.reason));
/**
 * What Household reads of Slack's answers when a connection is made: auth.test's (whose token it is) and the OAuth
 * sign-in's (oauth.v2.access: the user's token). Each field Slack may leave out is checked where it is used.
 */
const slackIdentitySchema = z.object({ team_id: z.string().optional(), user_id: z.string().optional(), bot_id: z.string().nullish(), team: z.string().optional(), user: z.string().optional() });
type SlackIdentity = z.infer<typeof slackIdentitySchema>;
const slackSigninSchema = z.object({
  team: z.object({ id: z.string().optional() }).nullish(),
  authed_user: z.object({ id: z.string().optional(), access_token: z.string().optional(), token_type: z.string().optional(), refresh_token: z.string().nullish(), expires_in: z.unknown().optional() }).nullish(),
});
/** One of those answers, parsed: an answer of another shape fails the connection plainly. */
function slackAnswer<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new HouseholdError("Slack connection failed: Slack's answer was not in the expected form; try again");
  return parsed.data;
}
const oauthInput = z.strictObject({
  writePolicy: connectorWritePolicySchema.optional(), allowWrite: z.boolean().default(false), pets: z.array(z.string().min(1).max(64)).max(100),
  /** The connection this sign-in reconnects (Reconnect): its bots bound already stay choosable. */
  connection: z.uuid().optional(),
});
/** Household's Slack app, or the one `HOUSEHOLD_SLACK_CLIENT_ID` names (a source build's own). */
export const slackClientId = (env: Record<string, string | undefined> = process.env) => env.HOUSEHOLD_SLACK_CLIENT_ID ?? "12549799067478.12553676041489";
/** What a `SlackConnectors` works with besides its store; each has a default (none: no files, writes or gate). */
export interface SlackConnectorsOptions {
  fetcher?: SlackFetch;
  /** The Slack app: Household's, or the one the environment names. */
  clientId?: string;
  now?: () => number;
  files?: SlackConnectorFiles;
  writes?: ConnectorWrites;
  /** The caller's live incarnation: what a sign-in under way binds, and a write is stamped with. */
  incarnation?: (caller: PetIdentity) => string | undefined;
  gate?: CallerGate;
  /** Who uses each connection, and how (Household's records); in memory, by `incarnation`, for one made alone. */
  bindings?: ConnectorBindings;
}
/** Owner-enrolled user tokens; each grant belongs to one house and explicitly selected regular bots. */
export class SlackConnectors {
  private houses: House[] = [];
  private active = new Map<string, AbortController>();
  private budgets = new Map<string, TokenBucket>();
  private generation = 0;
  private pending = new Map<string, Pending>();
  private refreshes = new Map<string, Promise<string>>();
  private readonly fetcher: SlackFetch;
  private readonly clientId: string;
  private readonly now: () => number;
  private readonly files?: SlackConnectorFiles;
  private readonly writes?: ConnectorWrites;
  private readonly incarnation: (caller: PetIdentity) => string | undefined;
  private readonly gate?: CallerGate;
  private readonly bindings: ConnectorBindings;
  constructor(private store: KeyValueStore, options: SlackConnectorsOptions = {}) {
    this.fetcher = options.fetcher ?? fetch;
    this.clientId = options.clientId ?? slackClientId();
    this.now = options.now ?? Date.now;
    this.files = options.files;
    this.writes = options.writes;
    this.incarnation = options.incarnation ?? (() => undefined);
    this.gate = options.gate;
    const of = options.incarnation;
    this.bindings = options.bindings ?? ConnectorBindings.alone(of && ((house, pet) => of({ house, pet })));
    // Its changes asked for approval are carried out by name, by these, whatever run asked (p2-design.md §2.2).
    if (this.writes) for (const descriptor of SLACK_APPROVAL_OPERATIONS) this.writes.bind(descriptor, this.executorOf(descriptor), this.gate, "core");
  }
  private read(): Connection[] { return JSON.parse(this.store.get(KEY) ?? "[]"); }
  /**
   * Its list written: every entry fail-closed with the mark (its bots and access are Household's records'), or nothing
   * written at all (`guardedConnectorList`, p4-design.md N1): an entry naming bots can only be an older Household's.
   */
  private write(items: Connection[]) { this.store.set(KEY, JSON.stringify(guardedConnectorList("slack", SLACK_FAIL_CLOSED, items))); }
  /** The bots bound to `c` now, each still the bot chosen (its live incarnation): what every call and claim is checked against. */
  private bots(c: Connection) { return this.bindings.bots("slack", c.house, c.id); }
  /** `c`'s access, as its owner chose it (read only with no binding). */
  private policy(c: Connection) { return this.bindings.policy("slack", c.house, c.id); }
  /** Whether bots may change anything through `c`: its owner allows it, and its token's scopes can. */
  private canWrite(c: Connection) { return this.policy(c) !== "disabled" && slackWritable(c.scopes); }
  private view(c: Connection): SlackConnectionView {
    return { writePolicy: this.policy(c), id: c.id, teamId: c.teamId, team: c.team, userId: c.userId, user: c.user, scopes: [...c.scopes], pets: this.bots(c), allowWrite: this.canWrite(c), connectedAt: c.connectedAt, needsReconnect: c.needsReconnect };
  }
  /**
   * A reload (any config write, a sideworker started or closed): only what it took away stops. A removed workspace's
   * connections go; the bindings of the rest stay as the owner left them (`core/connector-bindings.ts`), and reads under
   * way through one are cancelled only when it lost a caller. Pending sign-ins survive unless their workspace is gone.
   */
  setHouses(houses: House[]) {
    // All or nothing: what it reads first (which may fail, and then changes nothing); then the workspaces swapped and
    // the work of callers lost cancelled, measured against the workspaces it had.
    const saved = this.read();
    const kept = saved.filter(c => houses.some(h => h.name === c.house));
    const lost = saved.filter(c => !kept.includes(c) || callersLost(workspacePets(this.houses, c.house), workspacePets(houses, c.house), this.bots(c)));
    this.generation++;
    this.houses = structuredClone(houses);
    for (const c of lost) this.abort(c.id);
    this.write(kept);
    for (const [state, pending] of this.pending) if (!houses.some(h => h.name === pending.house) || pending.expires <= this.now()) this.pending.delete(state);
  }
  private house(name: string) {
    const house = this.houses.find(h => h.name === name);
    if (!house) throw new HouseholdError("Workspace not found");
    return house;
  }
  /** The owner's choice of bots, checked: bots it may bind now, or ones bound to it already (`bound`). */
  private pets(house: string, names: string[], bound: readonly string[] = []) {
    const chosen = ownerBindings(this.house(house).pets, names, bound);
    if (!chosen) throw new HouseholdError("Select configured bots from this workspace");
    return chosen;
  }
  list(house: string) { this.house(house); return { oauthReady: !!this.clientId, connections: this.read().filter(c => c.house === house).map(c => this.view(c)) }; }
  begin(house: string, input: unknown, _origin: string, binding: string) {
    const parsed = oauthInput.safeParse(input);
    if (!parsed.success) throw new HouseholdError("Select bots for Slack access");
    const grant = this.grant(house, parsed.data.pets, parsed.data.connection);
    const writePolicy = connectorWritePolicy(parsed.data.writePolicy, parsed.data.allowWrite);
    if (!this.clientId) throw new HouseholdError("Slack OAuth is not configured");
    for (const [state, p] of this.pending) if (p.expires <= this.now()) this.pending.delete(state);
    if (this.pending.size >= 20) throw new HouseholdError("Too many pending Slack connections; retry in ten minutes");
    const state = nonce(), verifier = nonce(), redirect = SLACK_REDIRECT;
    this.pending.set(state, { ...grant, allowWrite: writePolicy !== "disabled", writePolicy, binding, redirect, verifier, expires: this.now() + 600_000 });
    const url = new URL("https://slack.com/oauth/v2/authorize");
    url.search = new URLSearchParams({ client_id: this.clientId, scope: "", user_scope: [...SLACK_READ_SCOPES, ...(writePolicy !== "disabled" ? SLACK_WRITE_SCOPES : [])].join(","), redirect_uri: redirect, state, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }).toString();
    return { url: url.toString() };
  }
  async finish(url: URL, binding: string, house?: string) {
    const state = url.searchParams.get("state") ?? "", p = this.pending.get(state);
    if (!p || p.consumed || p.expires <= this.now() || p.binding !== binding || (house !== undefined && p.house !== house) || url.username !== "" || url.password !== "" || url.hash !== "" || url.searchParams.getAll("state").length !== 1 || url.searchParams.getAll("code").length > 1 || `${url.protocol}//${url.host}${url.pathname}` !== p.redirect) throw new HouseholdError("Slack sign-in expired or does not match this dashboard; start again");
    p.consumed = true;
    try {
      if (url.searchParams.has("error")) throw new HouseholdError("Slack connection was not authorized");
      const code = url.searchParams.get("code");
      if (!code || code.length > 4096) throw new HouseholdError("Missing Slack authorization code");
      this.granted(p);
      const { data: signin } = await slackOAuth(this.fetcher, { client_id: this.clientId, code, code_verifier: p.verifier, redirect_uri: p.redirect });
      const data = slackAnswer(slackSigninSchema, signin), user = data.authed_user;
      if (!user || !user.access_token || user.token_type !== "user") throw new HouseholdError("Slack did not grant user access");
      const { data: answer, scopes } = await slackRead(this.fetcher, user.access_token, "auth.test");
      const identity = slackAnswer(slackIdentitySchema, answer);
      if (identity.user_id !== user.id || identity.team_id !== data.team?.id || identity.bot_id) throw new HouseholdError("Slack authorization identity mismatch");
      if (this.pending.get(state) !== p) throw new HouseholdError("Slack connection was cancelled; start again");
      this.save(p.house, this.granted(p, identity), user.access_token, identity, scopes, { refreshToken: user.refresh_token ?? undefined, expiresAt: this.expiry(user.expires_in), clientId: this.clientId }, p.allowWrite, p.writePolicy);
      return p.house;
    } catch (error) {
      if (error instanceof HouseholdError) throw error;
      throw new HouseholdError("Slack sign-in failed; retry from Connectors");
    } finally { this.pending.delete(state); }
  }
  private expiry(seconds: unknown) {
    if (seconds === undefined) return undefined;
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) throw new HouseholdError("Invalid Slack token lifetime");
    return this.now() + seconds * 1000;
  }
  /** Saves a connection made, its bots checked by the caller (`granted`). */
  private save(house: string, pets: string[], token: string, data: SlackIdentity, scopes: string[], rotation: Pick<Connection, "refreshToken" | "expiresAt" | "clientId"> = {}, allowWrite = false, writePolicy = connectorWritePolicy(undefined, allowWrite)) {
    const teamId = data.team_id ?? "", userId = data.user_id ?? "";
    if (!/^T[A-Z0-9]+$/.test(teamId) || !/^[UW][A-Z0-9]+$/.test(userId) || data.bot_id) throw new HouseholdError("Use a user token, not a Slack bot token");
    if (!scopes.length || scopes.some(s => !([...SLACK_READ_SCOPES, ...SLACK_WRITE_SCOPES, "identify"] as string[]).includes(s))) throw new HouseholdError("Use a dedicated token with only the documented Slack connector scopes");
    const items = this.read(), old = items.find(c => c.house === house && c.teamId === teamId && c.userId === userId);
    // Its entry fail-closed with the mark; the bots and access chosen go to Household's records alone (N1), first:
    // records that can't take them now refuse the connection before anything else changes.
    const c: Connection = { id: randomUUID(), house, token, writePolicy: "disabled", allowWrite: false, teamId, team: data.team ?? teamId, userId, user: data.user ?? userId, scopes, pets: [CONNECTOR_MARK], connectedAt: new Date(this.now()).toISOString(), needsReconnect: false, ...rotation };
    this.bindings.choose("slack", house, c.id, { account: `${c.team} · ${c.user}`, accountId: accountOf(c), names: pets, writePolicy: allowWrite ? writePolicy : "disabled", ...(old ? { from: old.id } : {}) });
    // A new connection in its place: what waits for approval on the old one is cancelled, saying so (its card, its bot).
    if (old) { this.writes?.connectionRemoved("slack", house, old.id, "Slack", "reconnected"); this.abort(old.id); }
    this.write([...items.filter(i => i !== old), c]);
    if (old) this.bindings.remove("slack", house, old.id);
    return this.view(c);
  }
  async connect(house: string, input: unknown) {
    const parsed = slackConnectSchema.safeParse(input);
    if (!parsed.success) throw new HouseholdError("Enter a Slack User OAuth Token (xoxp-) and select bots");
    const grant = this.grant(house, parsed.data.pets, parsed.data.connection), generation = this.generation;
    try {
      const { data, scopes } = await slackRead(this.fetcher, parsed.data.token, "auth.test");
      if (generation !== this.generation) throw new HouseholdError("Workspace changed during connection; try again");
      const identity = slackAnswer(slackIdentitySchema, data);
      return this.save(house, this.granted(grant, identity), parsed.data.token, identity, scopes, {}, connectorWritePolicy(parsed.data.writePolicy, parsed.data.allowWrite) !== "disabled", connectorWritePolicy(parsed.data.writePolicy, parsed.data.allowWrite));
    } catch (error) {
      if (error instanceof HouseholdError) throw error;
      throw new HouseholdError(error instanceof SlackReadError ? error.message : "Slack connection failed; check the user token and try again");
    }
  }
  setPets(house: string, id: string, pets: string[], policy?: ConnectorWritePolicy) {
    this.house(house);
    const items = this.read();
    const c = items.find(c => c.house === house && c.id === id);
    if (!c) throw new HouseholdError("Connection not found");
    const bound = this.bots(c), allowed = this.pets(house, pets, bound);
    // Reads in progress stop only when a bot lost access (they share one controller per connection).
    const lost = bound.some(p => !allowed.includes(p));
    const changed = policy !== undefined && policy !== this.policy(c);
    const writePolicy = policy !== undefined ? connectorWritePolicySchema.parse(policy) : this.policy(c);
    this.bindings.choose("slack", house, id, { account: `${c.team} · ${c.user}`, accountId: accountOf(c), names: allowed, writePolicy });
    if (lost || changed) this.abort(id); return this.view(c);
  }
  /**
   * A deleted bot is no longer bound to any connection of its workspace (an owner's edit binds a bot made again under
   * its name anew); work under way for it is cancelled.
   */
  forgetBot(house: string, pet: string) {
    // A sign-in under way binds it no more either (a token connection being checked is caught by its incarnation).
    for (const p of this.pending.values()) if (p.house === house) p.pets = p.pets.filter(name => name !== pet);
    for (const id of this.bindings.forget("slack", house, pet)) this.abort(id);
  }
  /** The bots bound to any connection of the workspace (a bot taken out of the config among them): what a deletion clears. */
  boundBots(house: string) { return this.bindings.names("slack", house); }
  /** The secret values it keeps (tokens, passwords): what a log line on its failure is redacted of. */
  secretValues(): string[] { return this.read().flatMap(c => [c.token, ...(c.refreshToken ? [c.refreshToken] : [])]); }
  /**
   * The bots an owner chose for a connection being made, checked: each one it may bind now, or bound to the connection
   * it reconnects (`connection`, of this workspace); each as it is now.
   */
  private grant(house: string, names: string[], connection: string | undefined): Grant {
    this.house(house);
    const target = connection === undefined ? undefined : this.read().find(c => c.house === house && c.id === connection);
    if (connection !== undefined && !target) throw new HouseholdError("Connection not found");
    const pets = this.pets(house, names, target && this.bots(target));
    return { house, pets, chosen: chosenIncarnations(pets, pet => this.incarnation({ house, pet })), ...(target ? { connection: target.id } : {}) };
  }
  /**
   * The bots a connection being made binds as it is saved, checked again: still the bots chosen (one deleted or made
   * again meanwhile is not), each one it may bind now or bound to the connection it reconnects as that is now.
   */
  private granted(g: Grant, identity?: SlackIdentity) {
    const target = g.connection === undefined ? undefined : this.read().find(c => c.house === g.house && c.id === g.connection);
    // Those bound to it count only while it is still there and the account signed in to is its own (before Slack says
    // which, as it may be): another team or user is a new connection, given nothing of it.
    const bound = target && (!identity || (target.teamId === identity.team_id && target.userId === identity.user_id)) ? this.bots(target) : undefined;
    return this.pets(g.house, stillChosen(g.pets, g.chosen, pet => this.incarnation({ house: g.house, pet })), bound);
  }
  private abort(id: string) { this.active.get(id)?.abort(); this.active.delete(id); }
  disconnect(house: string, id: string) {
    this.house(house);
    const items = this.read();
    const gone = items.find(c => c.house === house && c.id === id);
    if (!gone) throw new HouseholdError("Connection not found");
    // What waits for approval on it is cancelled first, saying why (its card, its record, its bot).
    this.writes?.connectionRemoved("slack", house, id, "Slack");
    this.abort(id); this.write(items.filter(c => c !== gone));
    this.bindings.remove("slack", house, id);
    // Revoked at Slack too, so the token is dead everywhere; best effort: offline, it is gone from here all the same.
    void slackRead(this.fetcher, gone.token, "auth.revoke").catch(() => {});
  }
  /** Whether its connection `id` of workspace `house` is kept now (the start's check of what waited: `connectionGone`). */
  connected(house: string, id: string) { return this.read().some(c => c.house === house && c.id === id); }
  available(caller: PetIdentity) { return !this.gate?.revoked(caller) && mayUseConnectors(workspacePets(this.houses, caller.house), caller.pet); }
  /** Whether `caller` may use the connection `c` now (`core/connector-bindings.ts`). */
  private usable(caller: PetIdentity, c: Connection) { return !this.gate?.revoked(caller) && c.house === caller.house && mayUse(workspacePets(this.houses, caller.house), this.bots(c), caller.pet); }
  accounts(caller: PetIdentity) {
    return this.read().filter(c => this.usable(caller, c)).map(c => this.view(c));
  }
  catalog(caller: PetIdentity) {
    // Evaluate each connection separately: scopes from a read-only account cannot enable writes on another.
    return [...new Map(this.accounts(caller).flatMap(c => slackCatalog(c.scopes, c.allowWrite && c.writePolicy !== "disabled")).map(op => [op.name, op])).values()];
  }
  private allowed(caller: PetIdentity, id: string) {
    const c = this.read().find(c => c.id === id && this.usable(caller, c));
    if (!c) throw new HouseholdError("Slack connection unavailable to this bot");
    if (c.needsReconnect) throw new HouseholdError("Reconnect Slack in this workspace's Connectors page");
    return c;
  }
  private async access(c: Connection): Promise<string> {
    if (!c.expiresAt || c.expiresAt > this.now() + 60_000) return c.token;
    if (!c.refreshToken || !c.clientId) throw new SlackReadError("token_expired");
    if (this.refreshes.has(c.id)) return this.refreshes.get(c.id)!;
    const refresh = (async () => {
      const { data } = await slackOAuth(this.fetcher, { client_id: c.clientId!, grant_type: "refresh_token", refresh_token: c.refreshToken! });
      if (typeof data.access_token !== "string" || typeof data.refresh_token !== "string" || data.token_type !== "user") throw new SlackReadError("invalid_refresh_token");
      const items = this.read(), current = items.find(i => i.id === c.id);
      if (!current) throw new HouseholdError("Slack connection was removed");
      current.token = data.access_token; current.refreshToken = data.refresh_token; current.expiresAt = this.expiry(data.expires_in);
      if (!current.expiresAt) throw new SlackReadError("invalid_refresh_token");
      this.write(items); return current.token;
    })();
    this.refreshes.set(c.id, refresh);
    try { return await refresh; } finally { this.refreshes.delete(c.id); }
  }
  async request(caller: PetIdentity, id: string, operation: string, params: unknown, signal?: AbortSignal, clientRequestId?: string) {
    const c = this.allowed(caller, id), parsed = slackOperation(operation, params);
    if (parsed.spec.write && !this.canWrite(c)) throw new HouseholdError("Writing is disabled for this Slack connection");
    if (!slackHasScope(parsed.spec, c.scopes)) throw new HouseholdError("Slack token lacks the required scope; reconnect with the requested permissions");
    if (operation === "conversations.open" && !c.scopes.includes(String(parsed.params.users).includes(",") ? "mpim:write" : "im:write")) throw new HouseholdError("Slack token lacks the required scope for this DM type");
    // Per connection: its bots and their sideworkers share one Slack user's rate limits.
    const key = id;
    if (!this.budgets.has(key)) this.budgets.set(key, new TokenBucket(1, 10));
    if (!this.budgets.get(key)!.take()) throw new HouseholdError("Too many Slack requests; retry shortly");
    if (!this.active.has(id)) this.active.set(id, new AbortController());
    const controller = this.active.get(id)!;
    let uploadBytes: Uint8Array | undefined;
    const execute = async (signal?: AbortSignal) => {
      try {
        const token = await this.access(this.allowed(caller, id));
        if (controller.signal.aborted) throw new Error("cancelled");
        this.allowed(caller, id);
        const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
        combined.throwIfAborted();
        let data;
        if (operation === "files.download") {
          if (!this.files) throw new HouseholdError("Slack file storage is unavailable");
          const downloaded = await slackDownload(this.fetcher, token, String(parsed.params.file), combined);
          combined.throwIfAborted(); this.allowed(caller, id);
          const path = await this.files.save(caller, downloaded.filename, downloaded.bytes);
          data = { ok: true, file: parsed.params.file, path, filename: downloaded.filename, contentType: downloaded.contentType, size: downloaded.bytes.length };
        } else if (operation === "files.upload") {
          if (!this.files) throw new HouseholdError("Slack file storage is unavailable");
          const bytes = uploadBytes ?? await this.files.read(caller, String(parsed.params.path), SLACK_FILE_MAX_BYTES);
          combined.throwIfAborted(); this.allowed(caller, id);
          ({ data } = await slackUpload(this.fetcher, token, slackUploadRequest(slackUploadParams(parsed.params), bytes.length), bytes, combined));
        } else {
          ({ data } = await (parsed.spec.write ? slackWrite : slackRead)(this.fetcher, token, operation, parsed.params, combined));
        }
        combined.throwIfAborted();
        if (controller.signal.aborted) throw new Error("cancelled");
        this.allowed(caller, id);
        return { trust: "external", data };
      } catch (error) {
        if (error instanceof SlackReadError && RECONNECT.includes(error.reason)) this.reconnect(id, caller.house);
        if (error instanceof HouseholdError) throw error;
        throw new HouseholdError(error instanceof SlackReadError ? error.message : parsed.spec.write ? "Slack write outcome is unknown; inspect the message, reactions, files or read state before retrying" : "Slack request failed or was cancelled; retry shortly");
      }
    };
    if (parsed.spec.write && (this.policy(c) === "approval" || (clientRequestId !== undefined && this.writes))) {
      if (!this.writes) throw new HouseholdError("Connector approval service is unavailable; nothing changed");
      const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
      const prepare = operation === "files.upload" ? async () => {
        if (!this.files) throw new HouseholdError("Slack file storage is unavailable");
        try { uploadBytes = Uint8Array.from(await this.files.read(caller, String(parsed.params.path), SLACK_FILE_MAX_BYTES)); }
        catch { throw new HouseholdError("Could not snapshot the outbox file; nothing was uploaded"); }
        if (!uploadBytes.length || uploadBytes.length > SLACK_FILE_MAX_BYTES) throw new HouseholdError("Slack upload must be between 1 byte and 50 MiB");
        return { ...parsed.params, file: { size: uploadBytes.length, sha256: createHash("sha256").update(uploadBytes).digest("hex") } };
      } : undefined;
      // Asked for approval: carried out by name from what is approved (its content, an upload's file its blob),
      // whatever run decides it.
      const durable: DurableWrite = {
        descriptor: SLACK_APPROVAL_OPERATIONS.find((each) => each.id === operation)!, accountId: accountOf(c),
        ...(prepare ? {
          prepare: async (preparing: AbortSignal) => {
            const review = await prepare();
            preparing.throwIfAborted();
            const bytes = uploadBytes!;
            const blob: ApprovalBlob = { name: slackUploadParams(parsed.params).filename, type: "application/octet-stream", size: bytes.length, sha256: review.file.sha256, bytes };
            return { content: parsed.params, blobs: [blob], review };
          },
        } : {}),
      };
      return this.writes.run({ caller, gate: this.gate, provider: "slack", connection: id, account: `${c.team} · ${c.user}`, operation, requireApproval: this.policy(c) === "approval", params: parsed.params, prepare, label: "Slack", preview: (reviewed) => slackApprovalPreview(operation, reviewed), clientRequestId, signal: combined, held: () => uploadBytes?.length ?? 0, validate: () => {
        const current = this.allowed(caller, id);
        if (!this.canWrite(current)) throw new HouseholdError("Writing is disabled for this Slack connection");
      }, execute, durable });
    }
    return execute(signal);
  }
  /** A connection whose token Slack no longer takes: marked so (the owner connects it again). */
  private reconnect(id: string, house: string) {
    const items = this.read(), current = items.find(i => i.id === id && i.house === house);
    if (current) { current.needsReconnect = true; this.write(items); }
  }
  /**
   * How an approved change of `descriptor`'s operation is carried out, from its record alone (`ApprovalContext`): only
   * through the connection it was asked on, still the same Slack workspace and user (`accountId`), for a bot still bound
   * to it with writing allowed.
   */
  private executorOf(descriptor: ApprovalOperationDescriptor): ApprovalExecutor {
    return {
      authorize: (context) => { this.approvedConnection(context); },
      execute: (context, content, blobs, signal) => this.executeApproved(descriptor, context, content, blobs, signal),
    };
  }
  private approvedConnection(context: ApprovalContext): Connection {
    const c = this.allowed({ house: context.house, pet: context.agent }, context.connection ?? "");
    if (!this.canWrite(c)) throw new HouseholdError("Writing is disabled for this Slack connection now. Nothing was done.");
    if (accountOf(c) !== context.accountId) throw new HouseholdError("This Slack connection is signed in to another account now. Nothing was done.");
    return c;
  }
  /**
   * An approved change carried out: its request rebuilt from its content (`descriptor.request`), the token fetched now.
   * Nothing sent yet (the token, the bot's access, the connection), or a refusal Slack makes without carrying it out:
   * `NotDone`. An upload not yet completed has shared nothing: `NotDone` too. Anything else once a request went out may
   * have happened: Household says so and never retries.
   */
  private async executeApproved(descriptor: ApprovalOperationDescriptor, context: ApprovalContext, content: unknown, blobs: readonly ApprovalBlob[], signal: AbortSignal): Promise<unknown> {
    const id = context.connection ?? "";
    const request = descriptor.request(content, context.id, blobs) as SlackWire | SlackUploadWire;
    if (!this.active.has(id)) this.active.set(id, new AbortController());
    const controller = this.active.get(id)!;
    let token: string;
    try {
      token = await this.access(this.approvedConnection(context));
      // Still the account the owner approved for, after the token fetch (a reconnect meanwhile): else nothing is sent.
      this.approvedConnection(context);
    } catch (error) {
      if (error instanceof SlackReadError && RECONNECT.includes(error.reason)) this.reconnect(id, context.house);
      const words = error instanceof HouseholdError ? error.message.replace(/\.?$/, ".") : "Household could not get Slack's authorization; reconnect Slack if it persists.";
      throw new NotDone(/Nothing was done\.$/.test(words) ? words : `${words} Nothing was done.`);
    }
    /** Whether a request went out; for an upload, whether its completion did (before it, nothing is shared). */
    let sent = false, completing = false;
    // Every request is checked first, synchronously: one whose bot lost its access meanwhile sends nothing.
    const fetcher: SlackFetch = (url, init) => {
      controller.signal.throwIfAborted(); signal.throwIfAborted();
      sent = true;
      if (String(url) === "https://slack.com/api/files.completeUploadExternal") completing = true;
      return this.fetcher(url, init);
    };
    const upload = "start" in request;
    try {
      let data: unknown;
      if (upload) {
        const blob = blobs[0];
        if (!blob) throw new NotDone("The file to upload is missing. Nothing was uploaded.");
        ({ data } = await slackUpload(fetcher, token, request, blob.bytes, AbortSignal.any([controller.signal, signal])));
      } else ({ data } = await slackSend(fetcher, token, request, AbortSignal.any([controller.signal, signal])));
      return { trust: "external", data };
    } catch (error) {
      if (error instanceof NotDone) throw error;
      if (error instanceof SlackReadError && RECONNECT.includes(error.reason)) this.reconnect(id, context.house);
      const why = error instanceof SlackReadError ? ` (${error.reason})` : "";
      if (!sent) throw new NotDone("Nothing was sent to Slack: its bot lost its access, or the change was stopped. Nothing was done.");
      if (upload && !completing) throw new NotDone(`Slack did not take the file${why}, so it was not shared. Nothing was done.`);
      // A completed upload refused for its sharing may have left the file in Slack: only its rate limit says nothing happened.
      if (upload ? error instanceof SlackReadError && (error.reason === "ratelimited" || /^http_4\d\d$/.test(error.reason)) : refused(error)) throw new NotDone(`Slack refused the change${why}. Nothing was done.`);
      throw new MayHaveHappened("Slack did not confirm it, so it may have happened: check the conversation before asking again. It will not run again.");
    }
  }
  stop() { this.generation++; this.pending.clear(); for (const id of this.active.keys()) this.abort(id); }
}
