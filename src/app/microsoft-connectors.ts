import { callersLost, chosenIncarnations, mayUse, mayUseConnectors, ownerBindings, stillChosen, workspacePets } from "../core/connector-bindings";
import { connectorWritePolicy, connectorWritePolicySchema, type ConnectorWritePolicy } from "../core/connector-write-policy";
import { CONNECTOR_MARK, guardedConnectorList } from "../core/connector-lists";
import { ConnectorBindings } from "./connector-host";
import type { ConnectorWrites } from "./connector-writes";
import { NotDone, type ApprovalContext, type ApprovalExecutor, type ApprovalOperationDescriptor } from "../core/approval-records";
import { randomUUID } from "node:crypto";
import { MICROSOFT_FAIL_CLOSED, microsoftConnectSchema, type MicrosoftConnectionView, type MicrosoftAuthorizationView, type MicrosoftPollView } from "../core/microsoft-connectors";
import type { House } from "../core/household";
import { HouseholdError } from "../core/errors";
import type { PetIdentity } from "../infra/agent-api";
import type { KeyValueStore } from "../infra/sqlite-store";
import { microsoftClient, MICROSOFT_AUTHORITY, microsoftJson, MicrosoftHttpError, type MicrosoftFetch } from "../infra/microsoft/client";
import { microsoftCatalog, microsoftPage, microsoftRequest, microsoftApprovalPreview, MICROSOFT_APPROVAL_OPERATIONS, type MicrosoftWire } from "../infra/microsoft/operations";
import { TokenBucket } from "./token-bucket";
import type { CallerGate } from "./revocations";

const KEY = "house.connectors.microsoft.v1";
interface Connection extends MicrosoftConnectionView { house: string; subject: string; clientId: string; accessToken: string; refreshToken: string; expiresAt: number }
interface Pending {
  house: string; pets: string[]; write: boolean; writePolicy: ConnectorWritePolicy; binding: string; deviceCode?: string; expires: number; interval: number; nextPoll: number; busy: boolean; controller: AbortController;
  /** The bots chosen, each as it was then (`chosenIncarnations`). */
  chosen: ReadonlyMap<string, string | undefined>;
  /** The connection this sign-in reconnects, if any: its bots bound already stay choosable though disabled or not placed now. */
  connection?: string;
}
const grantedScopes = (value: unknown) => new Set(typeof value === "string" ? value.split(" ").map(s => s.replace(/^https:\/\/graph.microsoft.com\//i, "").toLowerCase()) : []);
const canRead = (scopes: Set<string>) => scopes.has("tasks.read") || scopes.has("tasks.readwrite");

/** What a `MicrosoftConnectors` works with besides its store; each has a default (none: no writes or gate). */
export interface MicrosoftConnectorsOptions {
  /** The OAuth client: Household's, or the one the environment names. */
  client?: { id: string };
  fetcher?: MicrosoftFetch;
  now?: () => number;
  writes?: ConnectorWrites;
  /** The caller's live incarnation: what a sign-in under way binds, and a write is stamped with. */
  incarnation?: (caller: PetIdentity) => string | undefined;
  gate?: CallerGate;
  /** Who uses each connection, and how (Household's records); in memory, by `incarnation`, for one made alone. */
  bindings?: ConnectorBindings;
}

/** The host owns OAuth and tokens; bots can call only the fixed To Do operation registry. */
export class MicrosoftConnectors {
  private houses: House[] = [];
  private pending = new Map<string, Pending>();
  private refreshes = new Map<string, Promise<string>>();
  private active = new Map<string, AbortController>();
  private budgets = new Map<string, TokenBucket>();
  private readonly client: { id: string };
  private readonly fetcher: MicrosoftFetch;
  private readonly now: () => number;
  private readonly writes?: ConnectorWrites;
  private readonly incarnation: (caller: PetIdentity) => string | undefined;
  private readonly gate?: CallerGate;
  private readonly bindings: ConnectorBindings;
  constructor(private store: KeyValueStore, options: MicrosoftConnectorsOptions = {}) {
    this.client = options.client ?? microsoftClient();
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
    this.writes = options.writes;
    this.incarnation = options.incarnation ?? (() => undefined);
    this.gate = options.gate;
    const of = options.incarnation;
    this.bindings = options.bindings ?? ConnectorBindings.alone(of && ((house, pet) => of({ house, pet })));
    // Its changes asked for approval are carried out by name, by these, whatever run asked (p2-design.md §2.2).
    if (this.writes) for (const descriptor of MICROSOFT_APPROVAL_OPERATIONS) this.writes.bind(descriptor, this.executorOf(descriptor), this.gate, "core");
  }
  private read(): Connection[] { return JSON.parse(this.store.get(KEY) ?? "[]"); }
  /**
   * Its list written: every entry fail-closed with the mark (its bots and access are Household's records'), or nothing
   * written at all (`guardedConnectorList`, p4-design.md N1): an entry naming bots can only be an older Household's.
   */
  private write(items: Connection[]) { this.store.set(KEY, JSON.stringify(guardedConnectorList("microsoft", MICROSOFT_FAIL_CLOSED, items))); }
  /** The bots bound to `c` now, each still the bot chosen (its live incarnation): what every call and claim is checked against. */
  private bots(c: Connection) { return this.bindings.bots("microsoft", c.house, c.id); }
  /** `c`'s access, as its owner chose it (read only with no binding). */
  private policy(c: Connection) { return this.bindings.policy("microsoft", c.house, c.id); }
  private view(c: Connection): MicrosoftConnectionView { return { writePolicy: this.policy(c), id: c.id, account: c.account, displayName: c.displayName, writable: c.writable, pets: this.bots(c), connectedAt: c.connectedAt, needsReconnect: c.needsReconnect || c.clientId !== this.client.id }; }
  private house(name: string) { const h = this.houses.find(h => h.name === name); if (!h) throw new HouseholdError("Workspace not found"); return h; }
  /** The owner's choice of bots, checked: enabled bots it may bind now, or ones bound to it already (`bound`). */
  private pets(house: string, names: string[], bound: readonly string[] = []) {
    const chosen = ownerBindings(this.house(house).pets, names, bound, { enabled: true });
    if (!chosen) throw new HouseholdError("Select enabled configured bots from this workspace");
    return chosen;
  }
  /**
   * A reload: a removed workspace's connections go; the bindings of the rest stay as the owner left them
   * (`core/connector-bindings.ts`), and work under way through one stops only when it lost a caller. A sign-in under way
   * whose bots can no longer be bound is dropped.
   */
  setHouses(houses: House[]) {
    // All or nothing: what it reads first (which may fail, and then changes nothing); then the workspaces swapped and
    // the work of callers lost cancelled, measured against the workspaces it had.
    const saved = this.read(), kept = saved.filter(c => houses.some(h => h.name === c.house));
    const lost = saved.filter(c => !kept.includes(c) || callersLost(workspacePets(this.houses, c.house), workspacePets(houses, c.house), this.bots(c)));
    this.houses = structuredClone(houses);
    for (const c of lost) this.abort(c.id);
    this.write(kept);
    for (const [id, p] of this.pending) {
      if (p.expires <= this.now()) { this.drop(id); continue; }
      try { this.granted(p); } catch { this.drop(id); }
    }
  }
  list(house: string) { this.house(house); return { ready: !!this.client.id, connections: this.read().filter(c => c.house === house).map(c => this.view(c)) }; }
  private drop(id: string) { this.pending.get(id)?.controller.abort(); this.pending.delete(id); }
  private enrollment(house: string, id: string, binding: string) {
    const p = this.pending.get(id);
    if (!p || p.house !== house || p.binding !== binding) throw new HouseholdError("Microsoft sign-in does not match this dashboard; start again");
    if (p.expires <= this.now()) { this.drop(id); throw new HouseholdError("Microsoft sign-in expired; start again"); }
    p.pets = this.granted(p); return p;
  }
  /** The connection a sign-in reconnects, of this workspace. */
  private target(house: string, id: string | undefined) {
    if (id === undefined) return undefined;
    this.house(house);
    const c = this.read().find(c => c.house === house && c.id === id);
    if (!c) throw new HouseholdError("Connection not found");
    return c;
  }
  /**
   * The bots a sign-in under way binds, checked again: still the bots chosen (one deleted or made again meanwhile is
   * not), each an enabled bot it may bind now or one bound to the connection it reconnects as that is now. Those bound
   * to it count only while it is still there and the account signed in to is its own (`sameAccount`; before Microsoft
   * says which, as it may be); another account is a new connection, given nothing of it.
   */
  private granted(p: Pending, sameAccount?: (c: Connection) => boolean) {
    const target = p.connection === undefined ? undefined : this.read().find(c => c.house === p.house && c.id === p.connection);
    const bound = target && (!sameAccount || sameAccount(target)) ? this.bots(target) : undefined;
    return this.pets(p.house, stillChosen(p.pets, p.chosen, pet => this.incarnation({ house: p.house, pet })), bound);
  }
  async begin(house: string, input: unknown, binding: string): Promise<MicrosoftAuthorizationView> {
    const parsed = microsoftConnectSchema.safeParse(input);
    if (!parsed.success) throw new HouseholdError("Select access and bots for this connection");
    const target = this.target(house, parsed.data.connection);
    const pets = this.pets(house, parsed.data.pets, target && this.bots(target));
    const writePolicy = connectorWritePolicy(parsed.data.writePolicy, parsed.data.write);
    if (!this.client.id) throw new HouseholdError("Microsoft OAuth is not configured on this host");
    for (const [id, p] of this.pending) if (p.expires <= this.now()) this.drop(id);
    if (this.pending.size >= 20) throw new HouseholdError("Too many pending connections; retry later");
    const id = randomUUID();
    const chosen = chosenIncarnations(pets, pet => this.incarnation({ house, pet }));
    const p: Pending = { house, pets, chosen, ...(target ? { connection: target.id } : {}), write: writePolicy !== "disabled", writePolicy, binding, expires: this.now() + 900_000, interval: 5, nextPoll: 0, busy: false, controller: new AbortController() };
    this.pending.set(id, p);
    try {
      const data = await microsoftJson(this.fetcher, `${MICROSOFT_AUTHORITY}/devicecode`, { method: "POST", body: new URLSearchParams({ client_id: this.client.id, scope: `offline_access User.Read ${p.write ? "Tasks.ReadWrite" : "Tasks.Read"}` }), signal: AbortSignal.any([p.controller.signal, AbortSignal.timeout(30_000)]) });
      const uri = new URL(data.verification_uri);
      if (!(["https://microsoft.com", "https://www.microsoft.com", "https://login.microsoftonline.com", "https://login.microsoft.com"].includes(uri.origin)) || uri.username || uri.password || uri.hash || typeof data.device_code !== "string" || !data.device_code || typeof data.user_code !== "string" || !/^[A-Za-z0-9-]{4,32}$/.test(data.user_code) || typeof data.expires_in !== "number" || data.expires_in <= 0) throw new Error("invalid device response");
      if (this.pending.get(id) !== p) throw new Error("cancelled");
      p.deviceCode = data.device_code;
      p.expires = this.now() + Math.min(data.expires_in, 900) * 1000;
      p.interval = typeof data.interval === "number" && Number.isFinite(data.interval) ? Math.max(5, Math.min(60, data.interval)) : 5;
      p.nextPoll = this.now() + p.interval * 1000;
      return { id, userCode: data.user_code, verificationUri: uri.toString(), expiresAt: new Date(p.expires).toISOString(), interval: p.interval };
    } catch {
      this.drop(id);
      throw new HouseholdError("Could not start Microsoft sign-in; check the app registration and Allow public client flows");
    }
  }
  cancel(house: string, id: string, binding: string) { this.enrollment(house, id, binding); this.drop(id); }
  private token(params: Record<string, string>, signal?: AbortSignal) { return microsoftJson(this.fetcher, `${MICROSOFT_AUTHORITY}/token`, { method: "POST", body: new URLSearchParams({ client_id: this.client.id, ...params }), ...(signal ? { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) } : {}) }); }
  async poll(house: string, id: string, binding: string): Promise<MicrosoftPollView> {
    const p = this.enrollment(house, id, binding);
    if (p.busy || this.now() < p.nextPoll || !p.deviceCode) return { status: "pending", interval: Math.max(p.interval, Math.ceil((p.nextPoll - this.now()) / 1000)) };
    p.busy = true; p.nextPoll = this.now() + p.interval * 1000;
    try {
      const tokens = await this.token({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: p.deviceCode }, p.controller.signal);
      if (typeof tokens.access_token !== "string" || typeof tokens.refresh_token !== "string") throw new Error("missing tokens");
      const scopes = grantedScopes(tokens.scope);
      if (!canRead(scopes)) throw new Error("missing task permission");
      const identity = await microsoftJson(this.fetcher, "https://graph.microsoft.com/v1.0/me?$select=id,displayName,mail,userPrincipalName", { headers: { authorization: `Bearer ${tokens.access_token}` }, signal: AbortSignal.any([p.controller.signal, AbortSignal.timeout(30_000)]) });
      if (typeof identity.id !== "string" || !identity.id) throw new Error("missing identity");
      if (this.pending.get(id) !== p) throw new Error("cancelled");
      this.enrollment(house, id, binding);
      const pets = this.granted(p, c => c.subject === identity.id);
      const items = this.read(), old = items.find(c => c.house === house && c.subject === identity.id);
      const account = [identity.mail, identity.userPrincipalName, identity.displayName].find(v => typeof v === "string" && v.length) ?? identity.id;
      // Its entry fail-closed with the mark; the bots and access chosen go to Household's records alone (N1), first:
      // records that can't take them now refuse the sign-in before anything else changes.
      const c: Connection = { id: randomUUID(), house, subject: identity.id, clientId: this.client.id, account, displayName: typeof identity.displayName === "string" ? identity.displayName : account, pets: [CONNECTOR_MARK], writable: p.write && scopes.has("tasks.readwrite"), accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: this.expiry(tokens.expires_in), writePolicy: "disabled", connectedAt: new Date(this.now()).toISOString(), needsReconnect: false };
      this.bindings.choose("microsoft", house, c.id, { account, accountId: identity.id, names: pets, writePolicy: p.writePolicy, ...(old ? { from: old.id } : {}) });
      // A new connection in its place: what waits for approval on the old one is cancelled, saying so (its card, its bot).
      if (old) { this.writes?.connectionRemoved("microsoft", house, old.id, "Microsoft To Do", "reconnected"); this.abort(old.id); }
      this.write([...items.filter(i => i !== old), c]);
      if (old) this.bindings.remove("microsoft", house, old.id);
      this.drop(id); return { status: "connected" };
    } catch (error) {
      if (error instanceof MicrosoftHttpError && this.pending.get(id) === p) {
        if (error.reason === "authorization_pending" || error.reason === "slow_down" || error.status === 429 || error.status >= 500) {
          if (error.reason === "slow_down") p.interval = Math.min(60, p.interval + 5);
          const retry = Math.max(p.interval, Math.min(900, Number(error.retryAfter) || 0));
          p.nextPoll = this.now() + retry * 1000;
          return { status: "pending", interval: retry };
        }
      }
      this.drop(id);
      // Its own words (bots that can't be given access, a sign-in that no longer matches), never the provider's.
      if (error instanceof HouseholdError) throw error;
      throw new HouseholdError("Microsoft sign-in failed, expired or was declined. Start again; work accounts may need administrator approval or may block device-code sign-in");
    } finally { p.busy = false; }
  }
  private expiry(seconds: unknown) { return this.now() + (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000; }
  setPets(house: string, id: string, pets: string[], policy?: ConnectorWritePolicy) {
    this.house(house);
    const items = this.read(), c = items.find(c => c.house === house && c.id === id);
    if (!c) throw new HouseholdError("Connection not found");
    const allowed = this.pets(house, pets, this.bots(c));
    const writePolicy = policy !== undefined ? connectorWritePolicySchema.parse(policy) : this.policy(c);
    this.bindings.choose("microsoft", house, id, { account: c.account, accountId: c.subject, names: allowed, writePolicy });
    this.abort(id); return this.view(c);
  }
  /**
   * A deleted bot is no longer bound to any connection of its workspace (an owner's edit binds a bot made again under
   * its name anew); work under way for it is cancelled.
   */
  forgetBot(house: string, pet: string) {
    // A sign-in under way binds it no more either.
    for (const p of this.pending.values()) if (p.house === house) p.pets = p.pets.filter(name => name !== pet);
    for (const id of this.bindings.forget("microsoft", house, pet)) this.abort(id);
  }
  /** The bots bound to any connection of the workspace (a bot taken out of the config among them): what a deletion clears. */
  boundBots(house: string) { return this.bindings.names("microsoft", house); }
  /** The secret values it keeps (tokens, passwords): what a log line on its failure is redacted of. */
  secretValues(): string[] { return this.read().flatMap(c => [c.accessToken, c.refreshToken]); }
  private abort(id: string) { this.active.get(id)?.abort(); this.active.delete(id); }
  disconnect(house: string, id: string) {
    this.house(house); const items = this.read();
    if (!items.some(c => c.house === house && c.id === id)) throw new HouseholdError("Connection not found");
    // What waits for approval on it is cancelled first, saying why (its card, its record, its bot).
    this.writes?.connectionRemoved("microsoft", house, id, "Microsoft To Do");
    this.abort(id); this.write(items.filter(c => c.house !== house || c.id !== id));
    this.bindings.remove("microsoft", house, id);
    // Local removal; account-wide provider consent revocation is a separate owner action.
  }
  /** Whether its connection `id` of workspace `house` is kept now (the start's check of what waited: `connectionGone`). */
  connected(house: string, id: string) { return this.read().some(c => c.house === house && c.id === id); }
  available(caller: PetIdentity) { return !this.gate?.revoked(caller) && mayUseConnectors(workspacePets(this.houses, caller.house), caller.pet); }
  /** Whether `caller` may use the connection `c` now (`core/connector-bindings.ts`). */
  private usable(caller: PetIdentity, c: Connection) { return !this.gate?.revoked(caller) && c.house === caller.house && mayUse(workspacePets(this.houses, caller.house), this.bots(c), caller.pet); }
  accounts(caller: PetIdentity) { return this.read().filter(c => this.usable(caller, c)).map(c => this.view(c)); }
  catalog(caller: PetIdentity) { const accounts = this.accounts(caller); return accounts.length ? microsoftCatalog(accounts.some(c => c.writable && c.writePolicy !== "disabled")) : []; }
  private allowed(caller: PetIdentity, id: string, write = false) {
    const c = this.read().find(c => c.id === id && this.usable(caller, c));
    if (!c) throw new HouseholdError("Microsoft connection unavailable to this bot");
    if (c.needsReconnect || c.clientId !== this.client.id) throw new HouseholdError("Reconnect this Microsoft account in Connectors");
    if (write && (!c.writable || this.policy(c) === "disabled")) throw new HouseholdError("This Microsoft account is read only; choose Ask me first or Full access; reconnect if write permission was not granted");
    return c;
  }
  private reconnect(id: string) { const items = this.read(), c = items.find(c => c.id === id); if (c) { c.needsReconnect = true; this.write(items); } }
  private async access(c: Connection, signal: AbortSignal): Promise<string> {
    if (c.expiresAt > this.now() + 60_000) return c.accessToken;
    if (this.refreshes.has(c.id)) return this.refreshes.get(c.id)!;
    const refresh = (async () => {
      try {
        const tokens = await this.token({ grant_type: "refresh_token", refresh_token: c.refreshToken }, signal);
        if (typeof tokens.access_token !== "string") throw new Error("missing token");
        const scopes = grantedScopes(tokens.scope);
        if (tokens.scope !== undefined && !canRead(scopes)) { this.reconnect(c.id); throw new HouseholdError("Microsoft task permission was removed; reconnect this account"); }
        const items = this.read(), current = items.find(i => i.id === c.id);
        if (!current || signal.aborted) throw new HouseholdError("Connection was removed or changed");
        current.accessToken = tokens.access_token; current.expiresAt = this.expiry(tokens.expires_in);
        if (typeof tokens.refresh_token === "string") current.refreshToken = tokens.refresh_token;
        if (tokens.scope !== undefined) current.writable = current.writable && scopes.has("tasks.readwrite");
        this.write(items); return current.accessToken;
      } catch (error) {
        if (error instanceof HouseholdError) throw error;
        if (error instanceof MicrosoftHttpError && ["invalid_grant", "interaction_required", "consent_required", "invalid_client", "unauthorized_client"].includes(error.reason ?? "")) { this.reconnect(c.id); throw new HouseholdError("Microsoft authorization expired or was revoked; reconnect this account"); }
        throw new HouseholdError("Could not refresh Microsoft authorization; retry or reconnect this account");
      }
    })();
    this.refreshes.set(c.id, refresh);
    try { return await refresh; } finally { this.refreshes.delete(c.id); }
  }
  async request(caller: PetIdentity, id: string, operation: string, params: unknown, signal?: AbortSignal, clientRequestId?: string) {
    const { url, spec, init, params: review } = microsoftRequest(operation, params), write = spec.write === true;
    const c = this.allowed(caller, id, write), budgetKey = `${caller.house}/${caller.pet}`;
    if (!this.budgets.has(budgetKey)) this.budgets.set(budgetKey, new TokenBucket(1, 10));
    if (!this.budgets.get(budgetKey)!.take()) throw new HouseholdError("Too many Microsoft requests; retry shortly");
    if (!this.active.has(id)) this.active.set(id, new AbortController());
    const controller = this.active.get(id)!;
    const execute = async (signal?: AbortSignal) => {
      try {
        const access = await this.access(this.allowed(caller, id, write), controller.signal);
        this.allowed(caller, id, write);
        controller.signal.throwIfAborted(); signal?.throwIfAborted();
        const data = await microsoftJson(this.fetcher, url, { ...init, headers: { ...init.headers, authorization: `Bearer ${access}` }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]) });
        // A successful mutation must be reported even if the owner removed access while it was running.
        if (!write) { controller.signal.throwIfAborted(); this.allowed(caller, id); }
        return { trust: "external", data: microsoftPage(data, url) };
      } catch (error) {
        if (error instanceof HouseholdError) throw error;
        if (error instanceof MicrosoftHttpError) {
          if (error.status === 401) this.reconnect(id);
          if (error.status === 429) throw new HouseholdError(`Microsoft rate limit; retry after ${error.retryAfter ?? "a few"} seconds`);
          if (error.status === 412) throw new HouseholdError("This task or list changed; read it again before editing");
          throw new HouseholdError(`Microsoft returned ${error.status}. Check account permissions and reconnect if needed.${write && error.status >= 500 ? " The change may have happened; inspect the task or list before retrying." : ""}`);
        }
        if (write) throw new HouseholdError("Microsoft request failed or was cancelled. The change may have happened; inspect the task or list before retrying");
        if (error instanceof Error && error.message.startsWith("Microsoft response too large")) throw new HouseholdError(error.message);
        throw new HouseholdError("Microsoft request failed or was cancelled; retry with a narrower request");
      }
    };
    if (write && (this.policy(c) === "approval" || (clientRequestId !== undefined && this.writes))) {
      if (!this.writes) throw new HouseholdError("Connector approval service is unavailable; nothing changed");
      // Asked for approval: carried out by name from what is approved (its content), whatever run decides it.
      const durable = { descriptor: MICROSOFT_APPROVAL_OPERATIONS.find((each) => each.id === operation)!, accountId: c.subject };
      return this.writes.run({ caller, gate: this.gate, provider: "microsoft", connection: id, account: c.account, operation, requireApproval: this.policy(c) === "approval", params: review, label: "Microsoft To Do", preview: (reviewed) => microsoftApprovalPreview(operation, reviewed), clientRequestId, signal: AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]), validate: () => { this.allowed(caller, id, true); }, execute, durable });
    }
    return execute(signal);
  }
  /**
   * How an approved change is carried out, from its record alone (`ApprovalContext`): only through the connection it
   * was asked on, still signed in to the same account, for a bot still bound to it with writing allowed; its request
   * rebuilt from its content, the token fetched now. Nothing sent yet, or a refusal Microsoft guarantees had no effect:
   * `NotDone`; anything else after a byte went out may have happened.
   */
  private executorOf(descriptor: ApprovalOperationDescriptor): ApprovalExecutor {
    const connection = (context: ApprovalContext) => {
      const c = this.allowed({ house: context.house, pet: context.agent }, context.connection ?? "", true);
      if (c.subject !== context.accountId) throw new HouseholdError("This Microsoft connection is signed in to another account now, so the change was not made. Nothing was done.");
      return c;
    };
    return {
      authorize: (context) => { connection(context); },
      execute: async (context, content, _blobs, signal) => {
        const id = context.connection ?? "";
        const request = descriptor.request(content, context.id, []) as MicrosoftWire;
        if (!this.active.has(id)) this.active.set(id, new AbortController());
        const controller = this.active.get(id)!;
        let access: string;
        try { access = await this.access(connection(context), controller.signal); connection(context); }
        catch (error) { throw new NotDone(`${error instanceof HouseholdError ? error.message.replace(/\.?$/, ".") : "Household could not get Microsoft's authorization."} Nothing was done.`); }
        // Stopped or revoked meanwhile: nothing was sent.
        if (controller.signal.aborted || signal.aborted) throw new NotDone("Nothing was sent to Microsoft: its bot lost its access, or the change was stopped. Nothing was done.");
        try {
          const data = await microsoftJson(this.fetcher, request.url, { method: request.method, headers: { ...request.headers, authorization: `Bearer ${access}` }, ...(request.body !== undefined ? { body: request.body } : {}), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000), signal]) });
          return { trust: "external", data };
        } catch (error) {
          if (error instanceof MicrosoftHttpError) {
            if (error.status === 401) this.reconnect(id);
            if (error.status === 429) throw new NotDone(`Microsoft rate limit: nothing was done. Ask again after ${error.retryAfter ?? "a few"} seconds.`);
            if (error.status === 412) throw new NotDone("This task or list changed since: nothing was done. Read it again before editing.");
            if (error.status < 500) throw new NotDone(`Microsoft refused the change (${error.status}): nothing was done. Check account permissions and reconnect if needed.`);
          }
          throw new HouseholdError("Microsoft request failed or was cancelled. The change may have happened; inspect the task or list before retrying");
        }
      },
    };
  }
  stop() { for (const id of this.active.keys()) this.abort(id); for (const id of this.pending.keys()) this.drop(id); }
}
